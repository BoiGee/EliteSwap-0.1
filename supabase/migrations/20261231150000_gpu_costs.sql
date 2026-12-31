-- What each rented GPU cost, and who used it. The renting job reports the type and hourly price the
-- provider lists for each machine, and the moment it was stopped.
ALTER TABLE public.platform_workers
  ADD COLUMN IF NOT EXISTS gpu_type text,
  ADD COLUMN IF NOT EXISTS hourly_usd numeric,
  ADD COLUMN IF NOT EXISTS stopped_at timestamptz;
ALTER TABLE public.platform_scaling
  ADD COLUMN IF NOT EXISTS gpu_hour_usd numeric,
  ADD COLUMN IF NOT EXISTS backup_gpu_hour_usd numeric;
UPDATE public.platform_scaling SET gpu_hour_usd = COALESCE(gpu_hour_usd, 2.69), backup_gpu_hour_usd = COALESCE(backup_gpu_hour_usd, 4.39) WHERE id = true;

-- Rentals before this change, from the provider's billing (seconds billed).
UPDATE public.platform_workers w
   SET gpu_type = b.gpu, hourly_usd = b.usd, stopped_at = LEAST(w.removed_at, w.started_at + make_interval(secs => b.secs))
  FROM (VALUES
    ('elite-engine-540a9a988d', 'NVIDIA H100 80GB HBM3', 4.39, 737),
    ('elite-engine-f46127badc', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 930),
    ('elite-engine-a637de13da', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 671),
    ('elite-engine-a33c6cec9b', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 719),
    ('elite-engine-b077e20b30', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 857),
    ('elite-engine-77921679fb', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 850),
    ('elite-engine-bef304fe0b', 'NVIDIA RTX PRO 6000 Blackwell Server Edition', 2.69, 921)
  ) AS b(id, gpu, usd, secs)
 WHERE w.id = b.id AND w.hourly_usd IS NULL;

-- Called by the renting job every minute. p_machines: [{"name","gpu","usd"}]; p_stopped: names just deleted.
CREATE OR REPLACE FUNCTION public.platform_rentals_note(p_machines jsonb, p_stopped text[])
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.platform_workers w SET gpu_type = m.gpu, hourly_usd = m.usd
    FROM jsonb_to_recordset(p_machines) AS m(name text, gpu text, usd numeric)
   WHERE w.id = m.name AND w.managed AND w.hourly_usd IS NULL AND m.usd > 0;
  UPDATE public.platform_workers SET stopped_at = now()
   WHERE managed AND id = ANY (p_stopped) AND stopped_at IS NULL;
  -- Keep the prices on the engine card in step with what was really charged.
  UPDATE public.platform_scaling c SET
      gpu_hour_usd = COALESCE((SELECT max(m.usd) FROM jsonb_to_recordset(p_machines) AS m(gpu text, usd numeric) WHERE m.gpu = c.gpu_id AND m.usd > 0), c.gpu_hour_usd),
      backup_gpu_hour_usd = COALESCE((SELECT max(m.usd) FROM jsonb_to_recordset(p_machines) AS m(gpu text, usd numeric) WHERE m.gpu = c.backup_gpu_id AND m.usd > 0), c.backup_gpu_hour_usd)
   WHERE c.id = true AND jsonb_array_length(p_machines) > 0;
$$;
REVOKE ALL ON FUNCTION public.platform_rentals_note(jsonb, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.platform_rentals_note(jsonb, text[]) TO service_role;

-- One row per session, plus one per rental nobody used. A rental's whole cost (starting, live and
-- waiting to stop) is shared between its sessions by live time, so the totals add up to what was paid.
CREATE OR REPLACE FUNCTION public.admin_gpu_costs(p_days integer DEFAULT 30)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_since timestamptz := now() - make_interval(days => p_days);
  v_rows jsonb;
  v_rentals jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  WITH r AS (
    SELECT w.id, w.managed, w.gpu_type, w.hourly_usd, w.started_at,
           w.managed AND w.stopped_at IS NULL AND w.removed_at IS NULL AS running,
           w.hourly_usd * extract(epoch FROM COALESCE(w.stopped_at, w.removed_at, now()) - w.started_at) / 3600 AS cost
      FROM public.platform_workers w
  ), s AS (
    SELECT ps.id, ps.worker_id, ps.started_at, ps.ended_at, ss.user_id,
           CASE WHEN ps.company_id <> 'e117e000-0000-4000-8000-000000000001' THEN c.name END AS company,
           GREATEST(extract(epoch FROM COALESCE(ps.ended_at, now()) - ps.started_at), 0) AS live_s
      FROM public.platform_sessions ps
      JOIN public.platform_companies c ON c.id = ps.company_id
      LEFT JOIN public.studio_sessions ss ON ss.session_id = ps.end_user_ref
     WHERE ps.started_at IS NOT NULL AND COALESCE(ps.end_user_ref, '') NOT LIKE 'gpu-test-%'
  ), t AS (
    SELECT worker_id, sum(live_s) AS live_s FROM s GROUP BY worker_id
  ), x AS (
    SELECT s.id::text AS id, s.started_at AS at, s.ended_at, s.user_id, s.company, r.id AS gpu, r.gpu_type, r.hourly_usd,
           true AS used, r.managed, r.running, s.live_s,
           r.hourly_usd * s.live_s / 3600 AS live_usd,
           CASE WHEN t.live_s > 0 THEN r.cost * s.live_s / t.live_s END AS total_usd
      FROM s JOIN r ON r.id = s.worker_id JOIN t ON t.worker_id = s.worker_id
     WHERE COALESCE(CASE WHEN r.managed THEN r.started_at END, s.started_at) >= v_since
    UNION ALL
    -- Nobody connected: name whoever asked for a GPU in the minutes before it was started.
    SELECT r.id, r.started_at, NULL, q.user_id, NULL, r.id, r.gpu_type, r.hourly_usd, false, true, r.running, 0, 0, r.cost
      FROM r LEFT JOIN LATERAL (
        SELECT a.user_id FROM (
          SELECT user_id, requested_at AS at FROM public.elite_engine_requests
          UNION ALL
          SELECT user_id, minted_at FROM public.studio_credential_mints WHERE NOT ok AND reason = 'no_shared_key_available') a
         WHERE a.at BETWEEN r.started_at - interval '3 minutes' AND r.started_at
         ORDER BY a.at DESC LIMIT 1) q ON true
     WHERE r.managed AND r.hourly_usd IS NOT NULL AND r.started_at >= v_since
       AND NOT EXISTS (SELECT 1 FROM s WHERE s.worker_id = r.id)
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', x.id, 'at', x.at, 'ended_at', x.ended_at, 'user_id', x.user_id,
           'who', COALESCE(x.company, u.email), 'gpu', x.gpu, 'gpu_type', x.gpu_type, 'hourly_usd', x.hourly_usd,
           'used', x.used, 'managed', x.managed, 'running', x.running, 'live_s', round(x.live_s),
           'live_usd', round(x.live_usd, 4), 'total_usd', round(x.total_usd, 4)) ORDER BY x.at DESC), '[]'::jsonb)
    INTO v_rows FROM x LEFT JOIN auth.users u ON u.id = x.user_id;

  SELECT jsonb_build_object('count', count(*), 'running', count(*) FILTER (WHERE stopped_at IS NULL AND removed_at IS NULL),
           'total_usd', COALESCE(round(sum(hourly_usd * extract(epoch FROM COALESCE(stopped_at, removed_at, now()) - started_at) / 3600), 4), 0))
    INTO v_rentals FROM public.platform_workers
   WHERE managed AND hourly_usd IS NOT NULL AND started_at >= v_since;

  RETURN jsonb_build_object('rentals', v_rentals, 'rows', v_rows);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_gpu_costs(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_gpu_costs(integer) TO authenticated;
