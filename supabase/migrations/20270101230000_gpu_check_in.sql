-- On 2027-01-01 a rented GPU started without a network. It could never report, yet counted as "starting"
-- for 25 minutes, so the customer waited 21 minutes. A GPU now checks in as soon as it starts
-- (start_public_worker.sh), minutes before the engine is loaded:
--   no check-in after 3 minutes: another GPU is rented; after 8 minutes the silent one is removed;
--   checked in but not ready after 12 minutes: removed (normal is 4 to 6).
-- The silent one is kept until 8 minutes because a slow image download looks the same.
ALTER TABLE public.platform_workers ADD COLUMN IF NOT EXISTS checked_in_at timestamptz;

CREATE OR REPLACE FUNCTION public.platform_worker_register(p_worker text, p_secret_hash text, p_url text, p_turn_url text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.platform_workers SET url = p_url, turn_url = p_turn_url, ready = false,
         checked_in_at = COALESCE(checked_in_at, now())
    WHERE id = p_worker AND secret_hash = p_secret_hash AND enabled;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'invalid_worker'); END IF;
  RETURN jsonb_build_object('registered', true);
END $$;

CREATE OR REPLACE FUNCTION public.platform_scale(p_machines text[], p_candidates jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  c public.platform_scaling;
  v_free integer;
  v_spare integer;
  v_wanted integer;
  v_waiting integer := 0;
  v_total integer;
  v_surplus integer;
  v_create jsonb := '[]'::jsonb;
  v_item jsonb;
BEGIN
  SELECT * INTO c FROM public.platform_scaling WHERE id = true FOR UPDATE;
  PERFORM public.platform_expire_sessions();

  UPDATE public.platform_workers w SET idle_since = CASE
      WHEN w.ready AND NOT EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended')
      THEN COALESCE(w.idle_since, now()) END
   WHERE w.managed AND w.enabled;
  UPDATE public.platform_workers SET ready_at = now() WHERE managed AND ready AND ready_at IS NULL;
  UPDATE public.elite_engine_requests r SET used_at = now()
   WHERE r.used_at IS NULL AND EXISTS (
     SELECT 1 FROM public.studio_sessions s
      WHERE s.user_id = r.user_id AND s.started_at >= r.requested_at AND s.end_reason IS DISTINCT FROM 'start_failed');

  -- Retire machines that vanished, never became ready, stopped answering, or have run for 10 hours
  -- (a fresh one replaces them; each machine also has its own stop time in case this job dies).
  UPDATE public.platform_workers w SET enabled = false, ready = false
   WHERE w.managed AND w.enabled AND (
        (w.started_at < now() - interval '3 minutes' AND NOT (w.id = ANY (p_machines)))
     OR (w.last_seen_at IS NULL AND w.checked_in_at IS NULL AND w.started_at < now() - interval '8 minutes')
     OR (w.last_seen_at IS NULL AND w.started_at < now() - interval '12 minutes')
     OR (w.last_seen_at < now() - interval '5 minutes')
     OR (w.idle_since IS NOT NULL AND w.started_at < now() - interval '10 hours'));

  IF c.enabled THEN
    -- People who said they are going live soon, or were turned away in the last 3 minutes, and are
    -- not connected now. Only while this engine is in use: the other providers log the same reason.
    IF EXISTS (SELECT 1 FROM public.studio_pricing_config WHERE active_provider = 'elite' OR elite_test_admins) THEN
      SELECT count(DISTINCT u.user_id) INTO v_waiting FROM (
          SELECT user_id FROM public.elite_engine_requests WHERE used_at IS NULL AND expires_at > now()
          UNION ALL
          SELECT user_id FROM public.studio_credential_mints
           WHERE NOT ok AND reason = 'no_shared_key_available' AND minted_at > now() - interval '3 minutes') u
       WHERE NOT EXISTS (SELECT 1 FROM public.studio_sessions s WHERE s.user_id = u.user_id AND s.ended_at IS NULL);
    END IF;
    v_wanted := GREATEST(c.min_spare, v_waiting);
  ELSE
    v_wanted := 0;
  END IF;

  -- Free now, or still starting. Machines started by hand count too, but are never removed here.
  -- One that hasn't checked in after 3 minutes probably has no network: don't wait for it.
  SELECT count(*) INTO v_free FROM public.platform_workers w
   WHERE w.enabled AND NOT EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended')
     AND (w.last_seen_at > now() - interval '30 seconds' OR (w.managed AND w.last_seen_at IS NULL
       AND (w.checked_in_at IS NOT NULL OR w.started_at > now() - interval '3 minutes')));

  -- Stop spare machines: at once when scaling is off, otherwise after the idle time.
  v_surplus := v_free - v_wanted;
  IF v_surplus > 0 THEN
    UPDATE public.platform_workers SET enabled = false, ready = false WHERE id IN (
      SELECT w.id FROM public.platform_workers w
       WHERE w.managed AND w.enabled
         AND NOT EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended')
         AND (NOT c.enabled OR w.idle_since < now() - make_interval(mins => c.idle_minutes))
       ORDER BY w.started_at LIMIT v_surplus);
  END IF;
  -- The machine is gone once the provider no longer lists it.
  UPDATE public.platform_workers SET removed_at = now()
   WHERE managed AND NOT enabled AND removed_at IS NULL AND NOT (id = ANY (p_machines));

  SELECT count(*) INTO v_total FROM (
    SELECT id FROM public.platform_workers WHERE managed AND removed_at IS NULL
    UNION SELECT unnest(p_machines)) t;
  v_spare := LEAST(v_wanted - v_free, c.max_workers - v_total);
  IF c.enabled AND v_spare > 0 THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_candidates) LIMIT v_spare LOOP
      INSERT INTO public.platform_workers (id, url, secret_hash, profile, enabled, ready, managed, started_at)
      VALUES (v_item->>'id', v_item->>'url', v_item->>'secret_hash', 'standard', true, false, true, now());
      v_create := v_create || jsonb_build_array(v_item->>'id');
    END LOOP;
  END IF;

  UPDATE public.platform_scaling SET last_run_at = now() WHERE id = true;
  RETURN jsonb_build_object(
    'create', v_create,
    -- Anything listed that isn't an enabled worker of ours: retired, or left over from a failed start.
    'remove', COALESCE((SELECT jsonb_agg(m) FROM unnest(p_machines) m
        WHERE NOT EXISTS (SELECT 1 FROM public.platform_workers w WHERE w.id = m AND w.enabled)), '[]'::jsonb),
    'config', to_jsonb(c));
END;
$$;
