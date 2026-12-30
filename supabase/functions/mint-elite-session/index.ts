// Reserves one of our own GPUs for a studio session the caller already opened through
// mint_studio_credentials(), and returns a one-time token the browser uses to connect to it
// (see src/hooks/useEliteRealtime.ts). The reference photo and the video go straight from the
// browser to the GPU; neither passes through here.
import { createClient } from "npm:@supabase/supabase-js@2";
import { issueSession } from "../_platform/handler.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-region",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const PRO_TIERS = new Set(["Professional", "Enterprise"]);
// Go live follows the same switch as the other provider: admins only until it is set to "all".
const GO_LIVE_FOR_ALL = (Deno.env.get("VIDU_GO_LIVE") || "").trim().toLowerCase() === "all";
// Drawn into the video by the GPU, so it is in every output. Same text as src/lib/trialMark.ts.
const TRIAL_MARK = "AI Generated video by Elite Toolz";
const BUSY = "The studio is busy right now. Please try again in a minute.";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ code: "UNAUTHORIZED", message: "Sign in required" }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const { data: ud, error: ue } = await admin.auth.getUser(authHeader.replace("Bearer ", ""));
    if (ue || !ud?.user) return json({ code: "UNAUTHORIZED", message: "Invalid session" }, 401);
    const userId = ud.user.id;

    const body = await req.json().catch(() => ({}));
    const pKey = String(body?.p_key || "").trim();
    const sessionId = String(body?.p_session_id || "").trim();
    if (!pKey || !sessionId) return json({ code: "BAD_REQUEST", message: "p_key and p_session_id are required" }, 400);

    const userClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } }, auth: { persistSession: false },
    });
    const [keyRes, sessionRes, configRes, testRes, profileRes, tierRes, adminRes, betaRes] = await Promise.all([
      admin.from("api_keys").select("id, active_session_id, remaining_ms").eq("key", pKey).eq("user_id", userId).maybeSingle(),
      admin.from("studio_sessions").select("session_id, is_trial").eq("session_id", sessionId).eq("user_id", userId).is("ended_at", null).maybeSingle(),
      admin.from("studio_pricing_config").select("active_provider").eq("id", true).maybeSingle(),
      admin.rpc("elite_test_applies", { p_user: userId }),
      admin.from("profiles").select("terms_accepted_at, terms_version").eq("user_id", userId).maybeSingle(),
      userClient.rpc("get_api_key_plan_tier", { p_key: pKey }),
      admin.rpc("has_role", { _user_id: userId, _role: "admin" }),
      admin.from("user_beta_features").select("feature").eq("user_id", userId).eq("feature", "ai_background").maybeSingle(),
    ]);
    if (keyRes.error || sessionRes.error) return json({ code: "DB_ERROR", message: "The studio couldn't check your session. Please try again." }, 500);
    if (!keyRes.data || keyRes.data.active_session_id !== sessionId || !sessionRes.data) {
      return json({ code: "FORBIDDEN", message: "Not an active session for this key" }, 403);
    }

    // Closes the session at no charge. The database refuses (and bills normally) if this session
    // already reached a GPU, so a failed retry can't erase time that was used.
    const fail = async (code: string, message: string, status: number) => {
      const { error } = await admin.rpc("fail_studio_session_start", { p_user_id: userId, p_session_id: sessionId, p_reason: code });
      if (error) console.error("[mint-elite-session] fail_studio_session_start failed", error.message);
      return json({ code, message }, status);
    };

    const isAdmin = adminRes.data === true;
    const live = !!body?.go_live;
    if (live && !isAdmin && !GO_LIVE_FOR_ALL) {
      return await fail("RTMP_NOT_AVAILABLE", "Go live isn't available on your account yet. Switch it off under Go live to connect.", 403);
    }
    // Direct streaming is a paid feature (and the other providers' direct streams carry no watermark).
    if (live && sessionRes.data.is_trial && !isAdmin) {
      return await fail("RTMP_NOT_ON_TRIAL", "Go live is available on paid plans. Switch it off under Go live to use your free trial.", 403);
    }
    // The Elite AI background is a Professional/Enterprise feature; the GPU enforces it from the token.
    const bg = isAdmin || PRO_TIERS.has(String(tierRes.data ?? "")) || !!betaRes.data;
    if (configRes.error || testRes.error || (configRes.data?.active_provider !== "elite" && testRes.data !== true)) {
      return await fail("PROVIDER_MISMATCH", "The studio was just updated. Reload the page and connect again.", 409);
    }

    const terms = profileRes.data?.terms_accepted_at ? String(profileRes.data.terms_version ?? "") : "";
    const remaining = keyRes.data.remaining_ms;
    const { data: result, error } = await admin.rpc("platform_create_studio_session", {
      p_session_id: sessionId,
      p_origin: req.headers.get("Origin") ?? "",
      p_terms_version: terms || null,
      // The studio's own meter ends the session; this is only the GPU's backstop.
      p_max_seconds: remaining != null && remaining > 0 ? Math.min(Math.ceil(remaining / 1000) + 15, 14400) : 14400,
    });
    if (error) {
      console.error("[mint-elite-session] reserve failed", error.message);
      return await fail("DB_ERROR", "The studio couldn't start your session. Please try again.", 500);
    }
    switch (result?.error) {
      case undefined: break;
      case "consent_required":
      case "consent_record_required": return await fail("TERMS_REQUIRED", "Please accept the Terms of Service, then connect again.", 403);
      case "no_capacity": return await fail("ELITE_BUSY", BUSY, 503);
      default:
        console.error("[mint-elite-session] refused:", result.error);
        return await fail("ELITE_ERROR", "The studio couldn't start your session. Please try again.", 502);
    }
    return json({ ok: true, ...(await issueSession(result, req.headers.get("Origin")!, { turnUrls: [], turnSecret: "" }, {
      bg, live, label: sessionRes.data.is_trial ? TRIAL_MARK : false,
    })) });
  } catch (e) {
    console.error("[mint-elite-session]", e instanceof Error ? e.message : "unknown error");
    return json({ code: "ERROR", message: "Unexpected error" }, 500);
  }
});
