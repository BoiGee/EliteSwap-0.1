-- A studio connect whose stream never started costs the user nothing.
--
-- Found 2026-12-19: when the Vidu account ran out of credit, every connect failed at
-- mint-vidu-rtc-session, yet each attempt still took 35 s off the user's key. Heartbeats start
-- as soon as the session opens (before Vidu answers), so pause_studio_session treated the failed
-- start as a warmed-up stream: warm-up floor (30 s) + teardown tail (5 s).
--
-- Vidu bills nothing for a realtime session it refused to create, so the edge function -- the
-- only party that knows authoritatively that the create failed -- now calls this to close the
-- session at zero cost. It runs only for the main stream (the Elite AI background is a second
-- stream on top of a running one), and only while the session has never had a stream
-- (vidu_pool_key_id is set on the first successful create).
--
-- It also marks the session for the two jobs that would otherwise re-bill it:
--   * reconcile_studio_session_floors() skips sessions that have a studio_session_reconciliations row;
--   * reap_handshake_burns() skips mints whose penalty_ms is already set.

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

REVOKE ALL ON FUNCTION public.fail_studio_session_start(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fail_studio_session_start(uuid, text, text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_studio_session_start(uuid, text, text) TO service_role;
