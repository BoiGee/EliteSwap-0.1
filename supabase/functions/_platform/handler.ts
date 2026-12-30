// Developer API request handling. Uses only web-standard APIs, so the same
// code runs in Supabase Edge Functions and in the local Node tests.

export type Rpc = (name: string, args: Record<string, unknown>) => Promise<any>;
export interface Config { turnUrls: string[]; turnSecret: string }

const encoder = new TextEncoder();
const MAX_JSON_BYTES = 16_384;
const STATUS: Record<string, number> = {
  invalid_key: 401, invalid_worker: 401, company_not_active: 403, company_not_verified: 403,
  origin_not_allowed: 403, end_user_verification_required: 400, consent_required: 400,
  consent_record_required: 400, not_found: 404, too_many_sessions: 429, rate_limited: 429,
  monthly_limit_reached: 402, no_capacity: 503,
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RETRY: Record<string, string> = { rate_limited: "60", no_capacity: "15" };

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const base64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)));
const base64url = (b: ArrayBuffer | Uint8Array) => base64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

async function hmac(hash: "SHA-1" | "SHA-256", key: string, text: string) {
  const k = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, encoder.encode(text));
}

export async function signToken(claims: object, key: string): Promise<string> {
  const part = (v: object) => base64url(encoder.encode(JSON.stringify(v)));
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  return `${body}.${base64url(await hmac("SHA-256", key, body))}`;
}

// Short-lived relay login in coturn's "use-auth-secret" format.
export const relaySecret = (signingKey: string) => sha256(`turn:${signingKey}`);
async function iceServers(config: Config, sessionId: string, lifetime: number) {
  if (!config.turnUrls.length || !config.turnSecret) return [];
  const username = `${Math.floor(Date.now() / 1000) + lifetime}:${sessionId}`;
  return [{ urls: config.turnUrls, username, credential: base64(await hmac("SHA-1", config.turnSecret, username)) }];
}

// Turns a reserved session into what the browser needs: a signed one-time token,
// the worker's address and a short-lived relay login.
// `bg` allows background replacement, `live` direct streaming to an RTMP address. `label` replaces
// the company's own setting: true for the standard label, or the text to draw into the video.
export async function issueSession(result: any, origin: string, config: Config,
  features: { bg: boolean; live: boolean; label?: boolean | string } = { bg: true, live: true }) {
  // A relay beside the worker has its own secret; the worker needs no relay then.
  const relay = result.turn_url
    ? { turnUrls: [result.turn_url], turnSecret: await relaySecret(result.signing_key) } : config;
  const ice = await iceServers(relay, result.session_id, result.max_seconds + 300);
  const token = await signToken({
    sid: result.session_id, wid: result.worker_id, exp: result.expires_at,
    origin, max: result.max_seconds, label: result.ai_label, ice: result.turn_url ? [] : ice, ...features,
  }, result.signing_key);
  return {
    session_id: result.session_id, client_token: token, connect_url: `${result.worker_url.replace(/\/$/, "")}/v1/connect`,
    ice_servers: ice, expires_at: result.expires_at, max_seconds: result.max_seconds, ai_label: result.ai_label,
  };
}

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const failure = (code: string) =>
  reply({ error: code }, STATUS[code] ?? 500, RETRY[code] ? { "Retry-After": RETRY[code] } : {});

async function readJson(req: Request): Promise<Record<string, any> | null> {
  const text = await req.text();
  if (text.length > MAX_JSON_BYTES) return null;
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
const text = (value: unknown, max = 200) =>
  typeof value === "string" && value.length <= max ? value : null;

export async function handle(req: Request, rpc: Rpc, config: Config): Promise<Response> {
  // Works with or without the /functions/v1/platform-api prefix.
  const path = new URL(req.url).pathname.replace(/^.*?(?=\/v1\/(sessions|usage|worker)(\/|$))/, "").replace(/\/$/, "");
  const bearer = /^Bearer (\S{20,200})$/.exec(req.headers.get("authorization") ?? "")?.[1];
  // No CORS headers on purpose: secret keys must never be used from a browser.
  if (!bearer) return failure("invalid_key");
  const hash = await sha256(bearer);
  try {
    if (path === "/v1/worker/report" && req.method === "POST") {
      const b = await readJson(req);
      if (!b || (b.session_id != null && !UUID.test(b.session_id))) return reply({ error: "invalid_request" }, 400);
      const result = await rpc("platform_worker_report", {
        p_worker: text(b.worker_id, 64) ?? "", p_secret_hash: hash, p_ready: b.ready === true,
        p_session: UUID.test(b.session_id) ? b.session_id : null, p_seconds: Number.isInteger(b.seconds) ? b.seconds : 0,
        p_ended: b.ended === true, p_reason: text(b.reason, 60),
      });
      return result.error ? failure(result.error) : reply(result);
    }
    if (path === "/v1/worker/register" && req.method === "POST") {
      const b = await readJson(req);
      const url = text(b?.url), turn = b?.turn_url == null ? null : text(b.turn_url);
      if (!b || !url || !/^https?:\/\/[A-Za-z0-9.:-]+$/.test(url)
          || (turn !== null && !/^turns?:[A-Za-z0-9.-]+:\d{1,5}\?transport=tcp$/.test(turn)) || (b.turn_url != null && turn === null)) {
        return reply({ error: "invalid_request" }, 400);
      }
      const result = await rpc("platform_worker_register", {
        p_worker: text(b.worker_id, 64) ?? "", p_secret_hash: hash, p_url: url, p_turn_url: turn });
      return result.error ? failure(result.error) : reply(result);
    }
    if (path === "/v1/usage" && req.method === "GET") {
      const result = await rpc("platform_usage", { p_key_hash: hash });
      return result.error ? failure(result.error) : reply(result);
    }
    if (path === "/v1/sessions" && req.method === "POST") {
      const b = await readJson(req);
      const profile = b?.profile ?? "standard";
      const origin = text(b?.origin);
      if (!b || !["standard", "hd"].includes(profile) || !origin) return reply({ error: "invalid_request" }, 400);
      const result = await rpc("platform_create_session", {
        p_key_hash: hash, p_profile: profile, p_origin: origin, p_end_user_ref: text(b.end_user_ref),
        p_declaration: {
          consent: b.consent === true, consent_record: text(b.consent_record),
          end_user_verification: text(b.end_user_verification), declared_at: new Date().toISOString(),
        },
      });
      if (result.error) return failure(result.error);
      return reply(await issueSession(result, origin, config), 201);
    }
    const id = /^\/v1\/sessions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(path)?.[1];
    if (id && (req.method === "GET" || req.method === "DELETE")) {
      const result = await rpc("platform_get_session", { p_key_hash: hash, p_session: id, p_end: req.method === "DELETE" });
      return result.error ? failure(result.error) : reply(result);
    }
    return failure("not_found");
  } catch (error) {
    console.error("[platform-api]", error instanceof Error ? error.message : "unknown error");
    return reply({ error: "internal_error" }, 500);
  }
}
