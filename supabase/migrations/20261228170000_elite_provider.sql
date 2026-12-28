-- Elite engine: our own GPUs as a third studio provider, next to Decart and Vidu.
--
-- Applying this changes nothing for users: active_provider stays as it is and the admin-only
-- trial starts switched off. Needs the platform_* tables (20261228130000, 20261228160000).
--
-- The studio is an ordinary company in the developer API, so GPU sessions, time limits and
-- usage work the same way for both. The studio's own meter (studio_sessions) still decides
-- when a user's session ends; closing it also stops the GPU session (trigger below).

ALTER TABLE public.studio_pricing_config DROP CONSTRAINT IF EXISTS studio_pricing_config_active_provider_check;
ALTER TABLE public.studio_pricing_config ADD CONSTRAINT studio_pricing_config_active_provider_check
  CHECK (active_provider IN ('decart', 'vidu', 'elite'));
ALTER TABLE public.studio_pricing_config
  ADD COLUMN IF NOT EXISTS elite_test_admins boolean NOT NULL DEFAULT false,
  -- With the Elite engine active and no GPU free, sessions run on Vidu instead of being refused.
  ADD COLUMN IF NOT EXISTS elite_fallback boolean NOT NULL DEFAULT true;

INSERT INTO public.platform_companies
  (id, name, status, verified_at, consent_mode, identity_check, ai_label,
   max_concurrent, monthly_minute_limit, max_session_seconds, requests_per_minute, allowed_origins)
VALUES
  ('e117e000-0000-4000-8000-000000000001', 'Elite Swap Studio', 'active', now(), 'attest_with_record', 'company', false,
   1000, 100000000, 14400, 10000,
   ARRAY['https://eliteswap.online', 'https://www.eliteswap.online', 'http://localhost:8080'])
ON CONFLICT (id) DO NOTHING;
-- The hash of a random value that is thrown away: no secret key exists that could match it.
INSERT INTO public.platform_keys (company_id, name, key_prefix, key_hash)
SELECT 'e117e000-0000-4000-8000-000000000001', 'studio (internal)', 'internal',
       encode(extensions.digest(extensions.gen_random_bytes(32), 'sha256'), 'hex')
 WHERE NOT EXISTS (SELECT 1 FROM public.platform_keys WHERE company_id = 'e117e000-0000-4000-8000-000000000001');

-- For the studio company, end_user_ref holds the studio session id.
CREATE INDEX IF NOT EXISTS platform_sessions_studio
  ON public.platform_sessions (end_user_ref) WHERE company_id = 'e117e000-0000-4000-8000-000000000001';

CREATE OR REPLACE FUNCTION public.elite_test_applies(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT COALESCE((SELECT elite_test_admins FROM public.studio_pricing_config WHERE id = true), false)
     AND public.has_role(p_user, 'admin'::app_role);
$$;
REVOKE ALL ON FUNCTION public.elite_test_applies(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.elite_test_applies(uuid) TO service_role;

-- Reserves a GPU for a studio session. Called only by the mint-elite-session edge function,
-- which has already proved that the user holds this studio session.
CREATE OR REPLACE FUNCTION public.platform_create_studio_session(
  p_session_id text, p_origin text, p_terms_version text, p_max_seconds integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_company constant uuid := 'e117e000-0000-4000-8000-000000000001';
  v_hash text;
  v_result jsonb;
  v_max integer;
BEGIN
  SELECT key_hash INTO v_hash FROM public.platform_keys WHERE company_id = v_company AND revoked_at IS NULL LIMIT 1;
  -- A retry replaces the attempt before it.
  UPDATE public.platform_sessions
     SET status = 'ended', ended_at = now(), end_reason = 'never_started'
   WHERE company_id = v_company AND end_user_ref = p_session_id AND status = 'reserved';
  IF (SELECT count(*) FROM public.platform_sessions WHERE company_id = v_company AND end_user_ref = p_session_id) >= 3 THEN
    RETURN jsonb_build_object('error', 'too_many_sessions');
  END IF;
  v_result := public.platform_create_session(v_hash, 'standard', p_origin, p_session_id,
    jsonb_build_object('consent', p_terms_version IS NOT NULL, 'consent_record', 'studio_terms:' || p_terms_version));
  IF v_result ? 'error' THEN RETURN v_result; END IF;
  UPDATE public.platform_sessions SET max_seconds = LEAST(max_seconds, GREATEST(p_max_seconds, 10))
   WHERE id = (v_result->>'session_id')::uuid RETURNING max_seconds INTO v_max;
  RETURN v_result || jsonb_build_object('max_seconds', v_max);
END;
$$;
REVOKE ALL ON FUNCTION public.platform_create_studio_session(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.platform_create_studio_session(text, text, text, integer) TO service_role;

-- However a studio session closes (disconnect, no time left, closed tab), its GPU is released:
-- the worker stops at its next report, within about 10 seconds.
CREATE OR REPLACE FUNCTION public.tg_studio_sessions_close_elite()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  BEGIN
    UPDATE public.platform_sessions
       SET end_requested = true,
           status = CASE WHEN status = 'reserved' THEN 'ended' ELSE status END,
           ended_at = CASE WHEN status = 'reserved' THEN now() ELSE ended_at END,
           end_reason = CASE WHEN status = 'reserved' THEN 'customer_ended' ELSE end_reason END
     WHERE company_id = 'e117e000-0000-4000-8000-000000000001' AND end_user_ref = NEW.session_id AND status <> 'ended';
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'elite session close failed: %', SQLERRM; -- never block the studio's own close
  END;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.tg_studio_sessions_close_elite() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS studio_sessions_close_elite ON public.studio_sessions;
CREATE TRIGGER studio_sessions_close_elite AFTER UPDATE OF ended_at ON public.studio_sessions
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL)
  EXECUTE FUNCTION public.tg_studio_sessions_close_elite();

-- Same as 20261219120000, plus: a session that reached one of our GPUs is billed normally.
CREATE OR REPLACE FUNCTION public.fail_studio_session_start(p_user_id uuid, p_session_id text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_key public.api_keys%ROWTYPE;
  v_session public.studio_sessions%ROWTYPE;
  v_restored bigint;
BEGIN
  IF p_user_id IS NULL OR p_session_id IS NULL OR p_session_id = '' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_request');
  END IF;

  SELECT * INTO v_key FROM public.api_keys
   WHERE user_id = p_user_id AND active_session_id = p_session_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'lock_not_held');
  END IF;

  SELECT * INTO v_session FROM public.studio_sessions
   WHERE session_id = p_session_id
     AND user_id = p_user_id
     AND api_key_id = v_key.id
     AND ended_at IS NULL
     AND vidu_pool_key_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_sessions p
        WHERE p.company_id = 'e117e000-0000-4000-8000-000000000001'
          AND p.end_user_ref = p_session_id AND p.started_at IS NOT NULL)
   FOR UPDATE;
  IF NOT FOUND THEN
    -- Already ended, or this session has had a stream: normal billing applies.
    RETURN jsonb_build_object('ok', false, 'reason', 'not_eligible');
  END IF;

  PERFORM set_config('app.bypass_key_guard', 'on', true);

  -- Put back whatever the heartbeats already took (they only ever lower remaining_ms).
  v_restored := CASE
    WHEN v_session.remaining_ms_at_start IS NULL THEN v_key.remaining_ms
    ELSE GREATEST(COALESCE(v_key.remaining_ms, 0), v_session.remaining_ms_at_start)
  END;

  UPDATE public.api_keys
     SET remaining_ms = v_restored,
         expires_at = NULL,
         active_session_id = NULL,
         active_session_started_at = NULL,
         last_session_ended_at = now()
   WHERE id = v_key.id;

  UPDATE public.studio_sessions
     SET ended_at = now(),
         end_reason = 'start_failed',
         duration_ms = 0,
         remaining_ms_at_end = COALESCE(v_restored, remaining_ms_at_end),
         last_debit_at = now()
   WHERE id = v_session.id;

  INSERT INTO public.studio_session_reconciliations (session_id, debited_ms, reason)
  VALUES (v_session.id, 0, 'start_failed_no_charge')
  ON CONFLICT (session_id) DO NOTHING;

  UPDATE public.studio_credential_mints
     SET penalty_ms = 0,
         penalty_reason = 'start_failed_no_charge',
         settled_at = COALESCE(settled_at, now())
   WHERE linked_session_id = p_session_id
     AND api_key_id = v_key.id
     AND penalty_ms IS NULL;

  RETURN jsonb_build_object(
    'ok', true,
    'reason', left(coalesce(p_reason, ''), 60),
    'restored_ms', GREATEST(COALESCE(v_restored, 0) - COALESCE(v_key.remaining_ms, 0), 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_elite_status()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'test_admins', (SELECT elite_test_admins FROM public.studio_pricing_config WHERE id = true),
    'workers', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', w.id,
        'state', CASE
          WHEN NOT w.enabled THEN 'disabled'
          WHEN w.last_seen_at IS NULL OR w.last_seen_at < now() - interval '30 seconds' THEN 'offline'
          WHEN EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended') THEN 'busy'
          WHEN w.ready THEN 'ready' ELSE 'starting' END,
        'last_seen_at', w.last_seen_at) ORDER BY w.id) FROM public.platform_workers w), '[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_elite_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_elite_status() TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_set_elite_test(p_on boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_before jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object('elite_test_admins', elite_test_admins) INTO v_before FROM public.studio_pricing_config WHERE id = true;
  UPDATE public.studio_pricing_config SET elite_test_admins = COALESCE(p_on, false), updated_at = now() WHERE id = true;
  PERFORM public.log_admin_action('studio_elite_test', 'studio_pricing_config', 'true', v_before,
    jsonb_build_object('elite_test_admins', COALESCE(p_on, false)), '{}'::jsonb);
  RETURN jsonb_build_object('test_admins', COALESCE(p_on, false));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_elite_test(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_elite_test(boolean) TO authenticated;

-- Same as 20261013210000, plus 'elite', which needs a GPU online before the switch.
CREATE OR REPLACE FUNCTION public.admin_set_active_provider(p_provider text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_before jsonb;
  v_after jsonb;
  v_active_keys integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF p_provider NOT IN ('decart', 'vidu', 'elite') THEN
    RAISE EXCEPTION 'invalid provider' USING ERRCODE = '22023';
  END IF;

  IF p_provider = 'elite' THEN
    IF NOT EXISTS (SELECT 1 FROM public.platform_workers WHERE enabled AND last_seen_at > now() - interval '30 seconds') THEN
      RAISE EXCEPTION 'No Elite engine GPU is online. Start one before switching.' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF p_provider = 'vidu' THEN
      SELECT count(*) INTO v_active_keys FROM public.vidu_shared_pool WHERE is_active;
    ELSE
      SELECT count(*) INTO v_active_keys FROM public.decart_shared_pool WHERE is_active;
    END IF;
    IF v_active_keys = 0 THEN
      RAISE EXCEPTION 'The % pool has no active key. Add or activate one before switching.',
        CASE WHEN p_provider = 'vidu' THEN 'Vidu' ELSE 'Decart' END
        USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT jsonb_build_object('active_provider', active_provider)
    INTO v_before
    FROM public.studio_pricing_config WHERE id = true;

  UPDATE public.studio_pricing_config
     SET active_provider = p_provider,
         updated_at = now()
   WHERE id = true;

  v_after := jsonb_build_object('active_provider', p_provider);

  PERFORM public.log_admin_action('studio_provider_switch', 'studio_pricing_config', 'true', v_before, v_after, '{}'::jsonb);

  RETURN v_after;
END;
$function$;

-- Same as 20261012120000, plus the admin-only trial and the 'elite' branch.
CREATE OR REPLACE FUNCTION public.mint_studio_credentials(p_key text)
 RETURNS TABLE(ok boolean, reason text, decart_key text, remaining_ms bigint, label text, is_trial boolean, session_id text, expires_at timestamp with time zone, message text, provider text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.api_keys%ROWTYPE;
  v_secret text;
  v_vidu_secret text;
  v_is_trial boolean;
  v_expired boolean;
  v_trial_exhausted boolean;
  v_foreign_exists boolean;
  v_new_session text;
  v_expires_at timestamptz;
  v_prior RECORD;
  v_prior_elapsed bigint;
  v_prior_bill bigint;
  v_prior_new_remaining bigint;
  v_min_bill bigint;
  v_live_ms bigint;
  v_live_interval interval;
  v_warmup_ms bigint;
  v_prior_floor bigint;
  v_rate_limit int;
  v_attempts int;
  v_window_start timestamptz;
  v_studio_locked boolean;
  v_lock_reason text;
  v_active_provider text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN QUERY SELECT false, 'not_authenticated'::text, NULL::text, NULL::bigint, NULL::text, false, NULL::text, NULL::timestamptz, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT COALESCE(handshake_floor_ms, 8000), COALESCE(reap_stale_ms, 8000), COALESCE(warmup_grace_ms, 30000), COALESCE(mint_rate_limit_per_min, 6), studio_locked, lock_reason, COALESCE(active_provider, 'decart')
    INTO v_min_bill, v_live_ms, v_warmup_ms, v_rate_limit, v_studio_locked, v_lock_reason, v_active_provider
    FROM public.studio_pricing_config LIMIT 1;
  IF v_min_bill IS NULL THEN v_min_bill := 8000; END IF;
  IF v_live_ms IS NULL THEN v_live_ms := 8000; END IF;
  IF v_warmup_ms IS NULL THEN v_warmup_ms := 30000; END IF;
  IF v_rate_limit IS NULL OR v_rate_limit <= 0 THEN v_rate_limit := 6; END IF;
  IF v_active_provider IS NULL THEN v_active_provider := 'decart'; END IF;
  -- Admin-only trial of the Elite engine: everyone else stays on the active provider.
  IF public.elite_test_applies(v_uid) THEN v_active_provider := 'elite'; END IF;
  v_live_interval := make_interval(secs => GREATEST(v_live_ms, 1000)::double precision / 1000.0);

  -- Platform-wide kill switch: blocks every connect attempt (trial and
  -- paid alike) before even looking up the key, so it can't be bypassed
  -- by key type or ownership state.
  IF COALESCE(v_studio_locked, false) THEN
    RETURN QUERY SELECT false, 'studio_locked'::text, NULL::text, NULL::bigint, NULL::text, false, NULL::text, NULL::timestamptz,
      COALESCE(NULLIF(trim(v_lock_reason), ''), 'The studio is temporarily unavailable. Please check back soon.'), v_active_provider;
    RETURN;
  END IF;

  SELECT * INTO v_row
    FROM public.api_keys
   WHERE key = trim(p_key) AND user_id = v_uid
   ORDER BY is_active DESC, created_at DESC
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    SELECT EXISTS(SELECT 1 FROM public.api_keys WHERE key = trim(p_key)) INTO v_foreign_exists;
    BEGIN
      INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
      VALUES (v_uid, NULL, NULL, false, CASE WHEN v_foreign_exists THEN 'not_owner' ELSE 'key_not_found' END);
    EXCEPTION WHEN OTHERS THEN NULL; END;
    IF v_foreign_exists THEN
      RETURN QUERY SELECT false, 'not_owner'::text, NULL::text, NULL::bigint, NULL::text, false, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    ELSE
      RETURN QUERY SELECT false, 'key_not_found'::text, NULL::text, NULL::bigint, NULL::text, false, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    END IF;
    RETURN;
  END IF;

  v_window_start := v_row.mint_attempts_window_start;
  v_attempts := COALESCE(v_row.mint_attempts_in_window, 0);
  IF v_window_start IS NULL OR v_window_start < now() - interval '60 seconds' THEN
    v_window_start := now();
    v_attempts := 0;
  END IF;
  IF v_attempts >= v_rate_limit THEN
    PERFORM set_config('app.bypass_key_guard', 'on', true);
    UPDATE public.api_keys
       SET mint_attempts_window_start = v_window_start,
           mint_attempts_in_window = v_attempts
     WHERE id = v_row.id;
    BEGIN
      INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
      VALUES (v_uid, v_row.id, v_row.label, false, 'too_many_attempts');
    EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN QUERY SELECT false, 'too_many_attempts'::text, NULL::text, v_row.remaining_ms, v_row.label, false, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    RETURN;
  END IF;
  PERFORM set_config('app.bypass_key_guard', 'on', true);
  UPDATE public.api_keys
     SET mint_attempts_window_start = v_window_start,
         mint_attempts_in_window = v_attempts + 1
   WHERE id = v_row.id;

  v_is_trial := COALESCE(v_row.label, '') ILIKE 'free trial%'
             OR COALESCE(v_row.label, '') ILIKE 'trial%'
             OR v_row.pool_key_id IS NOT NULL;
  v_expired := v_row.expires_at IS NOT NULL AND v_row.expires_at <= now();
  v_trial_exhausted := v_is_trial AND v_row.remaining_ms IS NOT NULL AND v_row.remaining_ms <= 0;

  IF NOT v_row.is_active OR (v_is_trial AND v_expired) OR v_trial_exhausted THEN
    BEGIN
      INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
      VALUES (v_uid, v_row.id, v_row.label, false, 'expired_or_inactive');
    EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN QUERY SELECT false, 'expired_or_inactive'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    RETURN;
  END IF;

  IF v_is_trial AND v_row.remaining_ms IS NOT NULL AND v_row.remaining_ms < 30000 THEN
    BEGIN
      INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
      VALUES (v_uid, v_row.id, v_row.label, false, 'trial_time_too_low');
    EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN QUERY SELECT false, 'trial_time_too_low'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    RETURN;
  END IF;

  IF v_row.active_session_id IS NOT NULL THEN
    SELECT s.session_id AS prior_session_id,
           s.started_at AS started_at,
           s.last_heartbeat_at AS last_heartbeat_at,
           s.first_heartbeat_at AS first_heartbeat_at,
           COALESCE(s.remaining_ms_at_start, v_row.remaining_ms) AS rem_start,
           COALESCE(s.min_bill_ms, v_min_bill) AS min_bill
      INTO v_prior
      FROM public.studio_sessions s
     WHERE s.session_id = v_row.active_session_id
       AND s.api_key_id = v_row.id
       AND s.user_id = v_uid
       AND s.ended_at IS NULL
     LIMIT 1;

    IF FOUND THEN
      IF v_prior.last_heartbeat_at > now() - v_live_interval THEN
        BEGIN
          INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
          VALUES (v_uid, v_row.id, v_row.label, false, 'already_active_elsewhere');
        EXCEPTION WHEN OTHERS THEN NULL; END;
        RETURN QUERY SELECT false, 'already_active_elsewhere'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
        RETURN;
      END IF;

      PERFORM set_config('app.bypass_key_guard', 'on', true);
      v_prior_elapsed := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_prior.started_at)) * 1000)::bigint);
      IF v_prior.first_heartbeat_at IS NULL AND v_prior_elapsed < v_warmup_ms THEN
        v_prior_floor := v_prior.min_bill;
      ELSE
        v_prior_floor := GREATEST(v_prior.min_bill, v_warmup_ms);
      END IF;
      v_prior_bill := GREATEST(v_prior_elapsed, v_prior_floor);
      IF v_prior.rem_start IS NOT NULL THEN
        v_prior_bill := LEAST(v_prior_bill, v_prior.rem_start);
        v_prior_new_remaining := GREATEST(0, v_prior.rem_start - v_prior_bill);
      ELSE
        v_prior_new_remaining := GREATEST(0, COALESCE(v_row.remaining_ms, 0) - v_prior_bill);
      END IF;

      UPDATE public.studio_sessions
         SET ended_at = now(),
             end_reason = 'superseded_by_new_mint',
             remaining_ms_at_end = v_prior_new_remaining,
             duration_ms = v_prior_bill,
             last_debit_at = now()
       WHERE session_id = v_prior.prior_session_id
         AND ended_at IS NULL;

      UPDATE public.api_keys
         SET remaining_ms = CASE
               WHEN v_prior_new_remaining IS NULL THEN remaining_ms
               ELSE LEAST(COALESCE(remaining_ms, v_prior_new_remaining), v_prior_new_remaining)
             END,
             active_session_id = NULL,
             active_session_started_at = NULL,
             expires_at = NULL
       WHERE id = v_row.id
         AND user_id = v_uid;

      SELECT * INTO v_row FROM public.api_keys WHERE id = v_row.id AND user_id = v_uid FOR UPDATE;
      IF v_row.remaining_ms IS NOT NULL AND v_row.remaining_ms <= 0 THEN
        UPDATE public.api_keys SET is_active = false WHERE id = v_row.id AND user_id = v_uid;
        BEGIN
          INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
          VALUES (v_uid, v_row.id, v_row.label, false, 'expired_or_inactive');
        EXCEPTION WHEN OTHERS THEN NULL; END;
        RETURN QUERY SELECT false, 'expired_or_inactive'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
        RETURN;
      END IF;
    ELSE
      PERFORM set_config('app.bypass_key_guard', 'on', true);
      UPDATE public.api_keys
         SET active_session_id = NULL, active_session_started_at = NULL, expires_at = NULL
       WHERE id = v_row.id
         AND user_id = v_uid;
      SELECT * INTO v_row FROM public.api_keys WHERE id = v_row.id AND user_id = v_uid FOR UPDATE;
    END IF;
  END IF;

  -- Admin trials don't fall back, so a trial always shows the engine being tried.
  IF v_active_provider = 'elite' AND NOT EXISTS (
       SELECT 1 FROM public.platform_workers w
        WHERE w.enabled AND w.ready AND w.profile = 'standard' AND w.last_seen_at > now() - interval '30 seconds')
     AND EXISTS (SELECT 1 FROM public.studio_pricing_config WHERE id = true AND active_provider = 'elite' AND elite_fallback)
     AND EXISTS (SELECT 1 FROM public.vidu_shared_pool WHERE is_active) THEN
    v_active_provider := 'vidu';
  END IF;

  -- Provider resolution: Decart hands back its raw pooled key directly (the
  -- browser's @decartai/sdk connects with it). Vidu's trust model is
  -- tighter -- the raw pooled key stays server-side; mint-vidu-rtc-session
  -- (a new edge function) resolves its own pooled key independently and
  -- performs the real Vidu API call. Here we only confirm a Vidu key is
  -- available, so we never open/bill a session against an empty pool.
  IF v_active_provider = 'vidu' THEN
    SELECT public.assign_shared_vidu_key() INTO v_vidu_secret;
    IF v_vidu_secret IS NULL THEN
      BEGIN
        INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
        VALUES (v_uid, v_row.id, v_row.label, false, 'no_shared_key_available');
      EXCEPTION WHEN OTHERS THEN NULL; END;
      RETURN QUERY SELECT false, 'no_shared_key_available'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
      RETURN;
    END IF;
  ELSIF v_active_provider = 'elite' THEN
    -- Our own GPUs: mint-elite-session reserves one. Here we only confirm one is free, so a
    -- session never opens (or bills) without a GPU to serve it.
    IF NOT EXISTS (
      SELECT 1 FROM public.platform_workers w
       WHERE w.enabled AND w.ready AND w.profile = 'standard' AND w.last_seen_at > now() - interval '30 seconds'
    ) THEN
      BEGIN
        INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
        VALUES (v_uid, v_row.id, v_row.label, false, 'no_shared_key_available');
      EXCEPTION WHEN OTHERS THEN NULL; END;
      RETURN QUERY SELECT false, 'no_shared_key_available'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
      RETURN;
    END IF;
  ELSE
    SELECT public.assign_shared_decart_key() INTO v_secret;
    IF v_secret IS NULL THEN
      BEGIN
        INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
        VALUES (v_uid, v_row.id, v_row.label, false, 'no_shared_key_available');
      EXCEPTION WHEN OTHERS THEN NULL; END;
      RETURN QUERY SELECT false, 'no_shared_key_available'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
      RETURN;
    END IF;

    PERFORM set_config('app.bypass_key_guard', 'on', true);
    INSERT INTO public.api_key_secrets(api_key_id, decart_key)
    VALUES (v_row.id, v_secret)
    ON CONFLICT (api_key_id) DO UPDATE SET decart_key = EXCLUDED.decart_key, updated_at = now();
  END IF;

  v_new_session := encode(extensions.gen_random_bytes(16), 'hex');

  IF v_row.remaining_ms IS NOT NULL AND v_row.remaining_ms > 0 THEN
    v_expires_at := now() + (v_row.remaining_ms || ' milliseconds')::interval;
    UPDATE public.api_keys
       SET expires_at = v_expires_at,
           active_session_id = v_new_session,
           active_session_started_at = now()
     WHERE id = v_row.id
       AND user_id = v_uid;
  ELSE
    v_expires_at := NULL;
    UPDATE public.api_keys
       SET active_session_id = v_new_session,
           active_session_started_at = now()
     WHERE id = v_row.id
       AND user_id = v_uid;
  END IF;

  BEGIN
    INSERT INTO public.studio_sessions(
      api_key_id, user_id, key_label, is_trial,
      session_id, started_at, last_heartbeat_at,
      remaining_ms_at_start, min_bill_ms
    ) VALUES (
      v_row.id, v_uid, v_row.label, v_is_trial,
      v_new_session, now(), now(),
      CASE WHEN v_row.remaining_ms IS NOT NULL AND v_row.remaining_ms > 0 THEN v_row.remaining_ms ELSE NULL END,
      v_min_bill
    );
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.api_keys
       SET expires_at = v_row.expires_at,
           active_session_id = v_row.active_session_id,
           active_session_started_at = v_row.active_session_started_at
     WHERE id = v_row.id
       AND user_id = v_uid;
    BEGIN
      INSERT INTO public.studio_credential_mints(user_id, api_key_id, key_label, ok, reason)
      VALUES (v_uid, v_row.id, v_row.label, false, 'session_open_failed');
    EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN QUERY SELECT false, 'session_open_failed'::text, NULL::text, v_row.remaining_ms, v_row.label, v_is_trial, NULL::text, NULL::timestamptz, NULL::text, v_active_provider;
    RETURN;
  END;

  BEGIN
    PERFORM public.record_studio_connect_attempt(v_row.key);
  EXCEPTION WHEN OTHERS THEN NULL; END;

  BEGIN
    INSERT INTO public.studio_credential_mints(
      user_id, api_key_id, key_label, expires_at,
      ok, reason, linked_session_id, settled_at
    ) VALUES (
      v_uid, v_row.id, v_row.label, v_expires_at,
      true, NULL, v_new_session, now()
    );
  EXCEPTION WHEN OTHERS THEN NULL; END;

  RETURN QUERY SELECT true, NULL::text, v_secret, v_row.remaining_ms, v_row.label, v_is_trial, v_new_session, v_expires_at, NULL::text, v_active_provider;
END;
$function$;
