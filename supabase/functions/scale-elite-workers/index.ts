// Starts and stops the rented GPU machines behind the Elite engine. Runs every minute from
// pg_cron (cron_invoke_edge); admins can also run it. All decisions, including the maximum
// number of machines, are made in the database by platform_scale(); this only carries them out.
//
// It only ever lists, creates and deletes machines whose name starts with PREFIX. Needs the
// secret RUNPOD_API_KEY.
import { createClient } from "npm:@supabase/supabase-js@2";
import { sha256 } from "../_platform/handler.ts";

const API = "https://api.runpod.io/v2/pods";
const PREFIX = "elite-engine-";
const MAX_STARTS_PER_RUN = 3;
const LIFETIME_MS = 15 * 60 * 60 * 1000; // the machine stops by itself even if this job dies

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
const random = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!, service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(url, service, { auth: { persistSession: false } });
  const bearer = (req.headers.get("Authorization") ?? "").replace(/^bearer\s+/i, "").trim();
  if (!safeEqual(bearer, service)) {
    const { data } = bearer ? await admin.auth.getUser(bearer) : { data: null };
    const { data: isAdmin } = data?.user ? await admin.rpc("has_role", { _user_id: data.user.id, _role: "admin" }) : { data: false };
    if (isAdmin !== true) return json({ error: "Forbidden" }, 403);
  }
  const finish = async (failed: string[], error: string | null, result: Record<string, unknown> = {}) => {
    if (error) console.error("[scale-elite-workers]", error);
    await admin.rpc("platform_scale_result", { p_failed: failed, p_error: error });
    return json({ ok: !error, error, ...result }, error ? 502 : 200);
  };

  const key = Deno.env.get("RUNPOD_API_KEY");
  if (!key) return await finish([], "The RUNPOD_API_KEY secret is not set");
  const call = (path: string, init: RequestInit = {}) => fetch(API + path, {
    ...init, signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...init.headers },
  });

  // Without a complete list nothing is started: the limit depends on it.
  const machines: { id: string; name: string; gpu: string | null; usd: number | null }[] = [];
  try {
    let cursor = "";
    for (let page = 0; ; page++) {
      const r = await call(cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
      if (!r.ok) return await finish([], `Listing GPUs failed (HTTP ${r.status})`);
      const body = await r.json();
      const items = Array.isArray(body) ? body : body.data ?? body.pods ?? body.items;
      if (!Array.isArray(items) || page > 20) return await finish([], "Listing GPUs returned an unexpected reply");
      for (const p of items) if (typeof p?.name === "string" && p.name.startsWith(PREFIX)) machines.push({ id: p.id, name: p.name, gpu: p.gpu?.id ?? null, usd: typeof p.cost === "number" ? p.cost : null });
      if (!body.pagination?.hasNextPage) break;
      cursor = body.pagination.nextCursor;
    }
  } catch {
    return await finish([], "Listing GPUs failed");
  }

  const secrets = new Map<string, string>();
  const candidates = await Promise.all(Array.from({ length: MAX_STARTS_PER_RUN }, async () => {
    const id = PREFIX + random(5), secret = random(32);
    secrets.set(id, secret);
    // The worker registers its real address when it is up.
    return { id, secret_hash: await sha256(secret), url: `https://${id}.invalid` };
  }));
  const { data: plan, error } = await admin.rpc("platform_scale", { p_machines: machines.map((m) => m.name), p_candidates: candidates });
  if (error) return await finish([], `Planning failed: ${error.message}`);

  const problems: string[] = [], failed: string[] = [], stopped: string[] = [];
  const removals = machines.filter((m) => plan.remove.includes(m.name)).map(async (m) => {
    try {
      const r = await call(`/${encodeURIComponent(m.id)}`, { method: "DELETE" });
      if (r.ok || r.status === 404) stopped.push(m.name);
      else problems.push(`Stopping a GPU failed (HTTP ${r.status}); trying again in a minute`);
    } catch { problems.push("Stopping a GPU failed; trying again in a minute"); }
  });
  const c = plan.config;
  const rent = (id: string, gpu: string) => call("", {
    method: "POST", headers: { "Idempotency-Key": `${id}-${gpu.replace(/\W+/g, "-")}` },
    body: JSON.stringify({
      name: id, cloud: "SECURE", dataCenterIds: [c.data_center], image: c.image, disk: 50,
      gpu: { id: gpu, count: 1, minCudaVersion: "12.8" },
      ports: ["3478/tcp", "8000/http"],
      mounts: { network: [{ volumeId: c.volume_id, path: "/workspace" }] },
      cmd: ["sh", "-c", `exec sh ${c.app_dir}/live_character/start_public_worker.sh`],
      env: {
        PLATFORM_API_URL: `${url}/functions/v1/platform-api`, PLATFORM_WORKER_ID: id,
        PLATFORM_WORKER_SECRET: secrets.get(id)!, LOXI_LOCAL_CACHE: "1",
        // The fast engine with steadied hair, approved by the owner on 2026-12-31.
        LOXI_LIGHT: "1", LOXI_STEADY: "0.7",
      },
      stopAt: new Date(Date.now() + LIFETIME_MS).toISOString(),
    }),
  });
  const starts = (plan.create as string[]).map(async (id) => {
    try {
      let r = await rent(id, c.gpu_id);
      // 400 is a definite refusal (none free), so nothing was created and the backup type is safe to try.
      if (r.status === 400 && c.backup_gpu_id && c.backup_gpu_id !== c.gpu_id) r = await rent(id, c.backup_gpu_id);
      if (!r.ok) {
        failed.push(id);
        problems.push(r.status === 401 || r.status === 403 ? "The GPU provider refused the API key" : `No GPU could be started (HTTP ${r.status})`);
      }
    } catch {
      // It may have been created anyway: then it is listed next time and removed as unknown.
      failed.push(id);
      problems.push("Starting a GPU timed out");
    }
  });
  await Promise.all([...removals, ...starts]);
  // For the admin's GPU Costs page. Renting goes on even if this fails.
  const { error: noteError } = await admin.rpc("platform_rentals_note", {
    p_machines: machines.filter((m) => m.gpu && m.usd).map(({ name, gpu, usd }) => ({ name, gpu, usd })), p_stopped: stopped,
  });
  if (noteError) console.error("[scale-elite-workers] recording costs failed:", noteError.message);
  return await finish(failed, problems[0] ?? null, { started: plan.create.length - failed.length, stopped: removals.length });
});
