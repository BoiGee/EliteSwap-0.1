-- Elite engine: start and stop rented GPUs with demand. One GPU serves one user.
--
-- Off by default, and applying this starts nothing. The scale-elite-workers edge function runs
-- every minute, tells platform_scale() which GPU machines exist, and carries out its answer.
-- max_workers is the hard spending limit: machines that exist, are starting or are being
-- removed all count towards it.
--
-- With min_spare = 0 nothing runs while nobody is live. A GPU takes minutes to start, so users are
-- asked after sign-in whether they are going live soon (elite_engine_request); anyone who connects
-- before a GPU is ready runs on Vidu (studio_pricing_config.elite_fallback).

CREATE TABLE IF NOT EXISTS public.platform_scaling (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled boolean NOT NULL DEFAULT false,
  min_spare integer NOT NULL DEFAULT 0 CHECK (min_spare BETWEEN 0 AND 10),
  max_workers integer NOT NULL DEFAULT 2 CHECK (max_workers BETWEEN 0 AND 50),
  idle_minutes integer NOT NULL DEFAULT 5 CHECK (idle_minutes BETWEEN 2 AND 240),
  gpu_id text NOT NULL DEFAULT 'NVIDIA H100 80GB HBM3',
  data_center text NOT NULL DEFAULT 'EUR-IS-1',
  volume_id text NOT NULL DEFAULT 'nwmvdscw7l',
  image text NOT NULL DEFAULT 'runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404',
  app_dir text NOT NULL DEFAULT '/workspace/candidates/elite-v3',
  last_run_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.platform_scaling (id) VALUES (true) ON CONFLICT DO NOTHING;
ALTER TABLE public.platform_scaling ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_scaling FROM PUBLIC, anon, authenticated;

ALTER TABLE public.platform_workers
  ADD COLUMN IF NOT EXISTS managed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ready_at timestamptz,
  ADD COLUMN IF NOT EXISTS idle_since timestamptz,
  ADD COLUMN IF NOT EXISTS removed_at timestamptz;

-- "I'm going live soon": keeps one GPU starting or ready for this person until it expires.
CREATE TABLE IF NOT EXISTS public.elite_engine_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS elite_engine_requests_user ON public.elite_engine_requests (user_id, requested_at DESC);
ALTER TABLE public.elite_engine_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.elite_engine_requests FROM PUBLIC, anon, authenticated;

-- p_machines: names of the GPU machines that exist now (only this system's names).
-- p_candidates: [{id, secret_hash, url}] new workers that may be created.
-- Returns which candidates to create, and which existing machines to delete.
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
     OR (w.last_seen_at IS NULL AND w.started_at < now() - interval '25 minutes')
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
  SELECT count(*) INTO v_free FROM public.platform_workers w
   WHERE w.enabled AND NOT EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended')
     AND (w.last_seen_at > now() - interval '30 seconds' OR (w.managed AND w.last_seen_at IS NULL));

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

-- What the signed-in user should see. offered: asking them makes sense (the engine is in use for
-- them, automatic GPUs are on, they have a paid key with time left, a GPU may still be started, and
-- they haven't left three started GPUs unused today). Free trials use a GPU only if one is ready.
CREATE OR REPLACE FUNCTION public.elite_engine_state()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_uid uuid := auth.uid();
  c public.platform_scaling;
  v_ready boolean;
  v_asked boolean;
  v_offered boolean;
  v_minutes numeric;
  v_running numeric;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('offered', false, 'state', 'off'); END IF;
  SELECT * INTO c FROM public.platform_scaling WHERE id = true;
  v_ready := EXISTS (SELECT 1 FROM public.platform_workers w
    WHERE w.enabled AND w.ready AND w.profile = 'standard' AND w.last_seen_at > now() - interval '30 seconds');
  v_asked := EXISTS (SELECT 1 FROM public.elite_engine_requests
    WHERE user_id = v_uid AND used_at IS NULL AND expires_at > now());
  v_offered := c.enabled
    AND (public.elite_test_applies(v_uid) OR EXISTS (SELECT 1 FROM public.studio_pricing_config WHERE id = true AND active_provider = 'elite'))
    AND EXISTS (SELECT 1 FROM public.api_keys k WHERE k.user_id = v_uid AND k.is_active
          AND (k.remaining_ms IS NULL OR k.remaining_ms > 60000)
          AND k.pool_key_id IS NULL AND COALESCE(k.label, '') NOT ILIKE 'free trial%' AND COALESCE(k.label, '') NOT ILIKE 'trial%')
    AND NOT EXISTS (SELECT 1 FROM public.studio_sessions s WHERE s.user_id = v_uid AND s.ended_at IS NULL)
    AND (v_ready OR v_asked OR (SELECT count(*) FROM public.platform_workers WHERE managed AND removed_at IS NULL) < c.max_workers)
    AND (public.has_role(v_uid, 'admin'::app_role) OR (SELECT count(*) FROM public.elite_engine_requests
          WHERE user_id = v_uid AND used_at IS NULL AND expires_at < now() AND requested_at > now() - interval '24 hours') < 3);
  -- How long recent GPUs took to get ready, less what the newest one has already done.
  SELECT avg(extract(epoch FROM t.ready_at - t.started_at)) / 60 INTO v_minutes FROM (
    SELECT ready_at, started_at FROM public.platform_workers
     WHERE managed AND ready_at IS NOT NULL ORDER BY ready_at DESC LIMIT 5) t;
  SELECT extract(epoch FROM now() - max(started_at)) / 60 INTO v_running FROM public.platform_workers
   WHERE managed AND enabled AND ready_at IS NULL;
  RETURN jsonb_build_object('offered', v_offered,
    'state', CASE WHEN v_ready THEN 'ready' WHEN v_asked THEN 'starting' ELSE 'off' END,
    'minutes', GREATEST(1, ceil(COALESCE(v_minutes, 8) - COALESCE(v_running, 0))));
END;
$$;

CREATE OR REPLACE FUNCTION public.elite_engine_request()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v jsonb;
BEGIN
  -- One request per person at a time, even from two tabs.
  PERFORM pg_advisory_xact_lock(hashtextextended('elite_engine_request:' || auth.uid()::text, 0));
  v := public.elite_engine_state();
  IF NOT (v->>'offered')::boolean OR EXISTS (SELECT 1 FROM public.elite_engine_requests
       WHERE user_id = auth.uid() AND used_at IS NULL AND expires_at > now()) THEN
    RETURN v;
  END IF;
  INSERT INTO public.elite_engine_requests (user_id) VALUES (auth.uid());
  -- Start now instead of at the next minute.
  BEGIN
    PERFORM public.cron_invoke_edge('scale-elite-workers', '{}'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'elite engine start will wait for the schedule: %', SQLERRM;
  END;
  RETURN public.elite_engine_state();
END;
$$;
REVOKE ALL ON FUNCTION public.elite_engine_state(), public.elite_engine_request() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.elite_engine_state(), public.elite_engine_request() TO authenticated;

-- A machine that could not be created frees its place at once. NULL error clears the last one.
CREATE OR REPLACE FUNCTION public.platform_scale_result(p_failed text[], p_error text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO 'public' AS $$
  UPDATE public.platform_workers SET enabled = false, ready = false WHERE managed AND id = ANY (p_failed);
  UPDATE public.platform_scaling SET last_error = left(p_error, 300) WHERE id = true;
$$;
REVOKE ALL ON FUNCTION public.platform_scale(text[], jsonb), public.platform_scale_result(text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.platform_scale(text[], jsonb), public.platform_scale_result(text[], text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_elite_scaling(p_enabled boolean, p_min_spare integer, p_max_workers integer, p_idle_minutes integer, p_fallback boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_before jsonb; v_after jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT to_jsonb(s) || jsonb_build_object('fallback', p.elite_fallback) INTO v_before
    FROM public.platform_scaling s, public.studio_pricing_config p WHERE s.id = true AND p.id = true;
  UPDATE public.platform_scaling s SET enabled = p_enabled, min_spare = p_min_spare, max_workers = p_max_workers,
         idle_minutes = p_idle_minutes, updated_at = now()
   WHERE id = true RETURNING to_jsonb(s) INTO v_after;
  UPDATE public.studio_pricing_config SET elite_fallback = p_fallback WHERE id = true;
  v_after := v_after || jsonb_build_object('fallback', p_fallback);
  PERFORM public.log_admin_action('elite_scaling', 'platform_scaling', 'true', v_before, v_after, '{}'::jsonb);
  RETURN v_after;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_elite_scaling(boolean, integer, integer, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_elite_scaling(boolean, integer, integer, integer, boolean) TO authenticated;

-- Same as 20261228170000, plus scaling; machines already removed are left out.
CREATE OR REPLACE FUNCTION public.admin_elite_status()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'test_admins', (SELECT elite_test_admins FROM public.studio_pricing_config WHERE id = true),
    'scaling', (SELECT to_jsonb(s) || jsonb_build_object('fallback', p.elite_fallback)
                  FROM public.platform_scaling s, public.studio_pricing_config p WHERE s.id = true AND p.id = true),
    'workers', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', w.id,
        'state', CASE
          WHEN EXISTS (SELECT 1 FROM public.platform_sessions s WHERE s.worker_id = w.id AND s.status <> 'ended') THEN 'busy'
          WHEN NOT w.enabled THEN CASE WHEN w.managed THEN 'stopping' ELSE 'disabled' END
          WHEN w.managed AND w.last_seen_at IS NULL THEN 'starting'
          WHEN w.last_seen_at IS NULL OR w.last_seen_at < now() - interval '30 seconds' THEN 'offline'
          WHEN w.ready THEN 'ready' ELSE 'starting' END,
        'last_seen_at', w.last_seen_at) ORDER BY w.id)
      FROM public.platform_workers w WHERE w.removed_at IS NULL), '[]'::jsonb));
END;
$$;

-- Every minute, but only while there is something to manage.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('scale-elite-workers', '* * * * *', $cron$
      SELECT public.cron_invoke_edge('scale-elite-workers', '{}'::jsonb)
       WHERE EXISTS (SELECT 1 FROM public.platform_scaling WHERE enabled)
          OR EXISTS (SELECT 1 FROM public.platform_workers WHERE managed AND removed_at IS NULL);
    $cron$);
  END IF;
END $$;
