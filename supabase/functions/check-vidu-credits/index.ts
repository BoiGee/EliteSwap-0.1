// check-vidu-credits: watches the Vidu credit balance behind the studio's
// shared key pool and alerts admins by Web Push (send-admin-push).
//
// Runs every 5 minutes from pg_cron (cron_invoke_edge). Admins can also run it
// from the Realtime Providers tab ("Check now"). Vidu's balance endpoint
// (GET /ent/v2/credits) is free and starts nothing.
//
// Keys that share a package list belong to one Vidu account; each account gets
// a row in vidu_credit_status with one of these levels:
//   ok     more than 10% of its live packages' credit left
//   low    10% or less
//   empty  under a minute of streaming left (1 credit per stream-second)
//   error  Vidu rejected the key (HTTP 401/403)
// Admins get a push whenever an account's level changes (including back to ok
// after a top-up), and a reminder every 6 hours while it stays low/empty/error.
//
// Optional body (service role or admin only):
//   { dry_run: true, low_pct?: number }  compute and return; no writes, no push
//   { test_push: true }                  also send a one-off "alerts are on" push
import { createClient } from "npm:@supabase/supabase-js@2";

const VIDU_API_HOST = Deno.env.get("VIDU_API_HOST") || "https://api.vidu.com";
const LOW_PCT = 10;
const EMPTY_CREDITS = 60;
const REMIND_MS = 6 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SAMPLE_KEEP_MS = 3 * 24 * 60 * 60 * 1000;

type Level = "ok" | "low" | "empty" | "error";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function safeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Vidu sends both number and *_int64 string forms; prefer the string.
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
// Vidu timestamps carry microseconds; trim to milliseconds before parsing.
const ts = (s: unknown, fallback: number): number => {
  if (typeof s !== "string") return fallback;
  const v = Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(v) ? v : fallback;
};
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtPct = (p: number) => (p > 0 && p < 1 ? "<1" : String(Math.floor(p)));
function fmtDuration(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
}

interface PoolKey { id: string; vidu_api_key: string; note: string | null }
interface Account {
  id: string;
  keys: { id: string; label: string }[];
  level: Level;
  remain: number | null;
  total: number | null;
  pct: number | null;
  concurrencyLimit: number | null;
  currentConcurrency: number | null;
  packages: unknown[] | null;
  error: string | null;
  rate: number | null; // credits per hour
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });

  // Service role (pg_cron) or a signed-in admin.
  const authHeader = req.headers.get("Authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  let allowed = safeEqual(bearer, SERVICE);
  if (!allowed && bearer) {
    const userClient = createClient(SUPABASE_URL, ANON, {
      global: { headers: { Authorization: `Bearer ${bearer}` } },
      auth: { persistSession: false },
    });
    const { data: claims } = await userClient.auth.getClaims(bearer);
    const uid = claims?.claims?.sub as string | undefined;
    if (uid) {
      const { data: isAdmin } = await admin.rpc("has_role", { _user_id: uid, _role: "admin" });
      allowed = !!isAdmin;
    }
  }
  if (!allowed) return json({ error: "Forbidden" }, 403);

  let body: any = {};
  try { body = await req.json(); } catch { /* no body */ }
  const dryRun = body?.dry_run === true;
  const lowPct = dryRun && Number.isFinite(Number(body?.low_pct)) ? Number(body.low_pct) : LOW_PCT;
  const testPush = body?.test_push === true && !dryRun;

  const [poolRes, cfgRes, prevRes] = await Promise.all([
    admin.from("vidu_shared_pool").select("id, vidu_api_key, note").eq("is_active", true),
    admin.from("studio_pricing_config").select("active_provider").eq("id", true).maybeSingle(),
    admin.from("vidu_credit_status").select("account_id, pool_key_ids, alert_level, alerted_at"),
  ]);
  if (poolRes.error) return json({ ok: false, error: poolRes.error.message }, 500);
  if (prevRes.error) return json({ ok: false, error: prevRes.error.message }, 500);
  const pool = (poolRes.data ?? []) as PoolKey[];
  const viduActive = (cfgRes.data as any)?.active_provider === "vidu";
  const prev = new Map((prevRes.data ?? []).map((r: any) => [r.account_id as string, r]));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  // 1. Read every active key's balance.
  const reads = await Promise.all(pool.map(async (k) => {
    try {
      const r = await fetch(`${VIDU_API_HOST}/ent/v2/credits?show_detail=true`, {
        headers: { Authorization: `Token ${k.vidu_api_key}` },
        signal: AbortSignal.timeout(15000),
      });
      const text = await r.text();
      if (r.status === 401 || r.status === 403) {
        return { k, kind: "rejected" as const, detail: `HTTP ${r.status}: ${text.slice(0, 160)}` };
      }
      if (!r.ok) return { k, kind: "transient" as const, detail: `HTTP ${r.status}: ${text.slice(0, 160)}` };
      return { k, kind: "ok" as const, data: JSON.parse(text) };
    } catch (e) {
      return { k, kind: "transient" as const, detail: String(e).slice(0, 160) };
    }
  }));

  // 2. Group keys into accounts and work out each account's level.
  const accounts = new Map<string, Account>();
  const transientKeyIds = new Set<string>();
  const transientErrors: string[] = [];
  for (const r of reads) {
    const label = (r.k.note ?? "").trim() || r.k.id.slice(0, 8);
    if (r.kind === "transient") {
      transientKeyIds.add(r.k.id);
      transientErrors.push(`${label}: ${r.detail}`);
      continue;
    }
    if (r.kind === "rejected") {
      accounts.set(`key:${r.k.id}`, {
        id: `key:${r.k.id}`, keys: [{ id: r.k.id, label }], level: "error",
        remain: null, total: null, pct: null, concurrencyLimit: null, currentConcurrency: null,
        packages: null, error: r.detail, rate: null,
      });
      continue;
    }
    const pkgs: any[] = Array.isArray(r.data?.packages) ? r.data.packages : [];
    const id = pkgs.length ? "pkg:" + pkgs.map((p) => String(p.id)).sort().join(",") : `key:${r.k.id}`;
    const existing = accounts.get(id);
    if (existing) { existing.keys.push({ id: r.k.id, label }); continue; }

    const live = pkgs.filter((p) => ts(p.valid_from, 0) <= now && now < ts(p.valid_to, Infinity));
    const remainOf = (p: any) => num(p.credit_remain_int64 ?? p.credit_remain);
    const remain = live.reduce((s, p) => s + remainOf(p), 0);
    // A package that's down to its last minute counts as used up, so an old,
    // nearly empty package doesn't inflate the base the 10% is measured on.
    const total = live.filter((p) => remainOf(p) >= EMPTY_CREDITS)
      .reduce((s, p) => s + num(p.credit_amount_int64 ?? p.credit_amount), 0);
    const pct = total > 0 ? Math.min(100, (remain / total) * 100) : 0;
    const level: Level = remain < EMPTY_CREDITS ? "empty" : pct <= lowPct ? "low" : "ok";
    const g = (Array.isArray(r.data?.general_remains) && r.data.general_remains[0]) ||
      (Array.isArray(r.data?.remains) && r.data.remains[0]) || null;
    accounts.set(id, {
      id, keys: [{ id: r.k.id, label }], level, remain, total, pct,
      concurrencyLimit: g ? num(g.concurrency_limit) : null,
      currentConcurrency: g ? num(g.current_concurrency) : null,
      packages: pkgs.map((p) => ({
        id: String(p.id), name: p.name ?? null,
        credit_amount: num(p.credit_amount_int64 ?? p.credit_amount), credit_remain: remainOf(p),
        purchase_at: p.purchase_at ?? null, valid_to: p.valid_to ?? null,
      })),
      error: null, rate: null,
    });
  }

  // 3. Spend rate from the last day's readings (top-ups are skipped over).
  const creditAccounts = [...accounts.values()].filter((a) => a.remain !== null);
  if (creditAccounts.length) {
    const { data: samples } = await admin.from("vidu_credit_samples")
      .select("account_id, credit_remain, checked_at")
      .in("account_id", creditAccounts.map((a) => a.id))
      .gte("checked_at", new Date(now - RATE_WINDOW_MS).toISOString())
      .order("checked_at", { ascending: true });
    for (const a of creditAccounts) {
      const series = (samples ?? []).filter((s: any) => s.account_id === a.id)
        .map((s: any) => ({ t: Date.parse(s.checked_at), v: num(s.credit_remain) }));
      if (!series.length) continue;
      series.push({ t: now, v: a.remain! });
      let spent = 0;
      for (let i = 1; i < series.length; i++) spent += Math.max(0, series[i - 1].v - series[i].v);
      const hours = (now - series[0].t) / 3600000;
      if (hours >= 1 && spent > 0) a.rate = spent / hours;
    }
  }

  const totalActiveKeys = pool.length;
  const summary = [...accounts.values()].map((a) => ({
    account_id: a.id, keys: a.keys.map((k) => k.label), level: a.level, credit_remain: a.remain,
    credit_total: a.total, pct: a.pct === null ? null : Math.round(a.pct * 10) / 10,
    credits_per_hour: a.rate === null ? null : Math.round(a.rate), concurrency: a.concurrencyLimit === null ? null
      : `${a.currentConcurrency}/${a.concurrencyLimit}`, error: a.error,
  }));

  const describe = (a: Account) =>
    `Vidu account (key${a.keys.length > 1 ? "s" : ""} ${a.keys.map((k) => k.label).join(", ")})`;
  const messageFor = (a: Account, prevLevel: Level, remind: boolean): { title: string; body: string } => {
    const who = describe(a);
    const partial = a.keys.length < totalActiveKeys;
    const again = remind ? "Reminder: " : "";
    if (a.level === "error") {
      return {
        title: `${again}Studio key rejected`,
        body: `Vidu rejected key ${a.keys[0].label} (${a.error}). Studio connects that land on it fail. Replace or deactivate it under Realtime Providers.`,
      };
    }
    const remain = a.remain ?? 0;
    const streaming = `about ${fmtDuration(remain / 3600)} of streaming`;
    const pace = a.rate ? `, ${fmtDuration(remain / a.rate)} at the last day's pace` : "";
    if (a.level === "low") {
      return {
        title: `${again}Studio credit low: ${fmtPct(a.pct ?? 0)}% left`,
        body: `${who}: ${fmt(remain)} of ${fmt(a.total ?? 0)} credits left (${streaming}${pace}). Top up at platform.vidu.com.`,
      };
    }
    if (a.level === "empty") {
      return {
        title: `${again}Studio is out of credit`,
        body: `${who}: ${fmt(remain)} credits left. ${partial ? "Studio connects that land on its keys fail" : "Every studio connect fails"} until it's topped up at platform.vidu.com${partial ? " or its keys are deactivated" : ""}.`,
      };
    }
    return {
      title: prevLevel === "error" ? "Studio key working again" : "Studio credit topped up",
      body: `${who}: ${fmt(remain)} credits left (${fmtPct(a.pct ?? 0)}%).`,
    };
  };

  if (dryRun) {
    const wouldAlert = [...accounts.values()].map((a) => {
      const p = prev.get(a.id);
      const prevLevel = (p?.alert_level ?? "ok") as Level;
      const changed = a.level !== prevLevel;
      const remind = !changed && a.level !== "ok" &&
        (!p?.alerted_at || now - Date.parse(p.alerted_at) >= REMIND_MS);
      return changed || remind ? messageFor(a, prevLevel, remind) : null;
    }).filter(Boolean);
    return json({ ok: true, dry_run: true, low_pct: lowPct, vidu_active: viduActive, accounts: summary, would_alert: wouldAlert, unreachable: transientErrors });
  }

  // 4. Record the readings.
  if (creditAccounts.length) {
    await admin.from("vidu_credit_samples").insert(
      creditAccounts.map((a) => ({ account_id: a.id, credit_remain: a.remain, checked_at: nowIso })),
    );
  }
  await admin.from("vidu_credit_samples").delete().lt("checked_at", new Date(now - SAMPLE_KEEP_MS).toISOString());

  if (accounts.size) {
    const { error: upErr } = await admin.from("vidu_credit_status").upsert(
      [...accounts.values()].map((a) => ({
        account_id: a.id,
        pool_key_ids: a.keys.map((k) => k.id),
        key_labels: a.keys.map((k) => k.label),
        credit_total: a.total,
        credit_remain: a.remain,
        pct: a.pct === null ? null : Math.round(a.pct * 100) / 100,
        level: a.level,
        concurrency_limit: a.concurrencyLimit,
        current_concurrency: a.currentConcurrency,
        credits_per_hour: a.rate === null ? null : Math.round(a.rate),
        packages: a.packages,
        error: a.error,
        checked_at: nowIso,
      })),
      { onConflict: "account_id" },
    );
    if (upErr) return json({ ok: false, error: upErr.message }, 500);
  }
  // Drop accounts that no longer have an active key, unless one of their keys
  // only failed to answer this time (keeps their alert state).
  const stale = [...prev.values()].filter((p: any) =>
    !accounts.has(p.account_id) &&
    !((p.pool_key_ids ?? []) as string[]).some((id) => transientKeyIds.has(id))
  ).map((p: any) => p.account_id as string);
  if (stale.length) await admin.from("vidu_credit_status").delete().in("account_id", stale);

  // 5. Alert on level changes, and remind every 6 hours while not ok.
  const pushes: { title: string; body: string; tag: string }[] = [];
  for (const a of accounts.values()) {
    const p = prev.get(a.id);
    const prevLevel = (p?.alert_level ?? "ok") as Level;
    const prevAt = (p?.alerted_at ?? null) as string | null;
    const changed = a.level !== prevLevel;
    const remind = !changed && a.level !== "ok" && (!prevAt || now - Date.parse(prevAt) >= REMIND_MS);
    if (!changed && !remind) continue;
    // Claim the alert, so an overlapping run (cron + "Check now") can't send it twice.
    let claim = admin.from("vidu_credit_status")
      .update({ alert_level: a.level, alerted_at: nowIso })
      .eq("account_id", a.id)
      .eq("alert_level", prevLevel);
    claim = prevAt ? claim.eq("alerted_at", prevAt) : claim.is("alerted_at", null);
    const { data: claimed } = await claim.select("account_id");
    if (!claimed?.length) continue;
    if (!viduActive) continue; // keep the state, but don't page anyone about an idle provider
    pushes.push({ ...messageFor(a, prevLevel, remind), tag: `vidu-credit-${a.id}` });
  }

  if (testPush) {
    const lines = [...accounts.values()].map((a) =>
      a.level === "error"
        ? `Key ${a.keys[0].label}: rejected by Vidu.`
        : `${describe(a)}: ${fmt(a.remain ?? 0)} of ${fmt(a.total ?? 0)} credits left (${fmtPct(a.pct ?? 0)}%).`
    );
    pushes.push({
      title: "Studio credit alerts are on",
      body: `${lines.join(" ") || "No active Vidu keys."} You'll get an alert at ${LOW_PCT}% and if it runs out.`,
      tag: "vidu-credit-test",
    });
  }

  // Called with a plain fetch carrying the service key, the same way the database
  // triggers call it: send-admin-push accepts only that exact bearer, and
  // supabase-js 2.120's functions.invoke got a 401 from it here.
  const sent: unknown[] = [];
  for (const m of pushes) {
    try {
      const r = await fetch(`${SUPABASE_URL}/functions/v1/send-admin-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}`, apikey: SERVICE },
        body: JSON.stringify({ event: "vidu_credit", title: m.title, body: m.body, url: "/admin", tag: m.tag }),
        signal: AbortSignal.timeout(20000),
      });
      const text = (await r.text()).slice(0, 300);
      let result: unknown = text;
      try { result = JSON.parse(text); } catch { /* not JSON */ }
      if (!r.ok) {
        result = `HTTP ${r.status}: ${text}`;
        console.warn("[check-vidu-credits] push failed", result);
      }
      sent.push({ title: m.title, result });
    } catch (e) {
      console.warn("[check-vidu-credits] push failed", e);
      sent.push({ title: m.title, result: `threw: ${String(e).slice(0, 160)}` });
    }
  }

  return json({ ok: true, vidu_active: viduActive, accounts: summary, alerts: sent, unreachable: transientErrors });
});
