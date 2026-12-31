-- Key Activity for the Elite engine: which engine each session used, failed starts apart from real
-- connections, and how often people had to wait for a GPU.

-- NULL when the session never got as far as an engine.
CREATE OR REPLACE FUNCTION public.studio_session_engine(p_elite boolean, p_vidu boolean, p_end_reason text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE WHEN p_elite THEN 'elite' WHEN p_vidu THEN 'vidu'
              WHEN p_end_reason = 'start_failed' THEN NULL ELSE 'unknown' END;
$$;

-- Same columns as before. A start that failed is no longer a connection and adds no used time.
CREATE OR REPLACE FUNCTION public.admin_list_key_activity(p_days integer DEFAULT 90, p_filter text DEFAULT 'all'::text)
 RETURNS TABLE(key_id uuid, user_id uuid, user_email text, label text, assigned_at timestamp with time zone, expires_at timestamp with time zone, remaining_ms bigint, is_active boolean, active_session_id text, is_trial boolean, sessions_count bigint, first_session_at timestamp with time zone, last_activity_at timestamp with time zone, total_used_ms bigint, handshake_burn_ms bigint, unlinked_mint_count bigint, debt_collected_ms bigint, pending_debt_ms bigint, status text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT (
    public.has_role(auth.uid(), 'admin')
    OR public.has_role(auth.uid(), 'sec_admin')
    OR public.has_role(auth.uid(), 'moderator')
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  RETURN QUERY
  WITH agg AS (
    SELECT
      s.api_key_id,
      count(*) FILTER (WHERE s.end_reason IS DISTINCT FROM 'start_failed')::bigint AS cnt,
      min(s.started_at) FILTER (WHERE s.end_reason IS DISTINCT FROM 'start_failed') AS first_at,
      max(COALESCE(s.ended_at, s.last_heartbeat_at, s.started_at)) AS last_at,
      COALESCE(sum(
        CASE
          WHEN s.end_reason = 'start_failed' THEN COALESCE(s.duration_ms, 0)
          WHEN s.ended_at IS NULL THEN
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - s.started_at)) * 1000)::bigint)
          WHEN COALESCE(s.duration_ms, 0) > 0 THEN s.duration_ms
          ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(s.ended_at, s.last_heartbeat_at, s.started_at) - s.started_at)) * 1000)::bigint)
        END
      ), 0)::bigint AS used_ms
    FROM public.studio_sessions s
    WHERE s.api_key_id IS NOT NULL
    GROUP BY s.api_key_id
  ),
  burns AS (
    SELECT api_key_id,
           COALESCE(sum(penalty_ms), 0)::bigint AS burn_ms,
           count(*) FILTER (WHERE penalty_ms IS NOT NULL)::bigint AS burn_cnt
      FROM public.studio_credential_mints
     WHERE ok = true
     GROUP BY api_key_id
  ),
  debt_events AS (
    SELECT (elem->>'key_id')::uuid AS api_key_id,
           SUM((elem->>'taken_ms')::bigint)::bigint AS debt_collected_ms
      FROM public.admin_audit_logs al,
           LATERAL jsonb_array_elements(COALESCE(al.metadata->'per_key', '[]'::jsonb)) elem
     WHERE al.action = 'studio_time_debt_collected'
     GROUP BY 1
  ),
  pending_debts AS (
    SELECT d.user_id AS debt_user_id, SUM(GREATEST(d.owed_ms - COALESCE(d.settled_ms, 0), 0))::bigint AS pending_ms
      FROM public.studio_time_debts d
     WHERE d.settled_at IS NULL
     GROUP BY d.user_id
  )
  SELECT
    k.id AS key_id,
    k.user_id,
    u.email::text AS user_email,
    k.label,
    k.assigned_at,
    k.expires_at,
    k.remaining_ms,
    k.is_active,
    k.active_session_id,
    (k.label ILIKE '%trial%') AS is_trial,
    COALESCE(a.cnt, 0) AS sessions_count,
    a.first_at AS first_session_at,
    a.last_at AS last_activity_at,
    (COALESCE(a.used_ms, 0) + COALESCE(b.burn_ms, 0) + COALESCE(de.debt_collected_ms, 0))::bigint AS total_used_ms,
    COALESCE(b.burn_ms, 0)::bigint AS handshake_burn_ms,
    COALESCE(b.burn_cnt, 0)::bigint AS unlinked_mint_count,
    COALESCE(de.debt_collected_ms, 0)::bigint AS debt_collected_ms,
    COALESCE(pd.pending_ms, 0)::bigint AS pending_debt_ms,
    CASE
      WHEN k.active_session_id IS NOT NULL THEN 'in_use'
      WHEN COALESCE(k.remaining_ms, 0) <= 0 THEN 'exhausted'
      WHEN k.expires_at IS NOT NULL AND k.expires_at < now() AND COALESCE(a.cnt, 0) = 0 THEN 'expired_unused'
      WHEN k.expires_at IS NOT NULL AND k.expires_at < now() THEN 'expired_used'
      WHEN k.is_active THEN 'active'
      ELSE 'inactive'
    END AS status
  FROM public.api_keys k
  LEFT JOIN auth.users u ON u.id = k.user_id
  LEFT JOIN agg a ON a.api_key_id = k.id
  LEFT JOIN burns b ON b.api_key_id = k.id
  LEFT JOIN debt_events de ON de.api_key_id = k.id
  LEFT JOIN pending_debts pd ON pd.debt_user_id = k.user_id
  WHERE k.assigned_at IS NOT NULL
    AND (
      k.assigned_at >= now() - make_interval(days => p_days)
      OR k.active_session_id IS NOT NULL
      OR (a.last_at IS NOT NULL AND a.last_at >= now() - make_interval(days => p_days))
    )
    AND (
      p_filter = 'all'
      OR (p_filter = 'never_used' AND COALESCE(a.cnt, 0) = 0)
      OR (p_filter = 'active'     AND k.is_active AND (k.expires_at IS NULL OR k.expires_at > now()))
      OR (p_filter = 'expired_unused' AND k.expires_at IS NOT NULL AND k.expires_at < now() AND COALESCE(a.cnt, 0) = 0)
      OR (p_filter = 'trial'      AND k.label ILIKE '%trial%')
    )
  ORDER BY COALESCE(a.last_at, k.assigned_at) DESC;
END;
$function$;

-- Same as before, plus the engine and GPU of each session.
CREATE OR REPLACE FUNCTION public.admin_key_session_detail(p_key_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_key jsonb;
  v_sessions jsonb;
  v_mints jsonb;
  v_debts jsonb;
  v_user_id uuid;
BEGIN
  IF NOT (
    public.has_role(auth.uid(), 'admin')
    OR public.has_role(auth.uid(), 'sec_admin')
    OR public.has_role(auth.uid(), 'moderator')
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  SELECT jsonb_build_object(
           'key_id', k.id, 'user_id', k.user_id, 'label', k.label,
           'user_email', p.email, 'display_name', p.display_name,
           'assigned_at', k.assigned_at, 'created_at', k.created_at,
           'expires_at', k.expires_at, 'is_active', k.is_active,
           'remaining_ms', GREATEST(COALESCE(k.remaining_ms, 0), 0),
           'active_session_id', k.active_session_id,
           'active_session_started_at', k.active_session_started_at,
           'last_session_ended_at', k.last_session_ended_at
         ),
         k.user_id
    INTO v_key, v_user_id
  FROM public.api_keys k
  LEFT JOIN public.profiles p ON p.user_id = k.user_id
  WHERE k.id = p_key_id;

  IF v_key IS NULL THEN
    RAISE EXCEPTION 'Key not found';
  END IF;

  SELECT COALESCE(jsonb_agg(x ORDER BY x->>'started_at' DESC), '[]'::jsonb)
    INTO v_sessions
  FROM (
    SELECT jsonb_build_object(
      'id', s.id,
      'session_id', s.session_id,
      'started_at', s.started_at,
      'first_heartbeat_at', s.first_heartbeat_at,
      'last_heartbeat_at', s.last_heartbeat_at,
      'ended_at', s.ended_at,
      'end_reason', s.end_reason,
      'is_trial', s.is_trial,
      'billed_ms', GREATEST(COALESCE(s.duration_ms, 0), 0),
      'wall_ms', GREATEST((EXTRACT(EPOCH FROM (COALESCE(s.ended_at, now()) - s.started_at)) * 1000)::bigint, 0),
      'remaining_ms_at_start', s.remaining_ms_at_start,
      'remaining_ms_at_end', s.remaining_ms_at_end,
      'min_bill_ms', s.min_bill_ms,
      'reconciled_ms', COALESCE((SELECT SUM(rr.debited_ms) FROM public.studio_session_reconciliations rr WHERE rr.session_id = s.id), 0),
      'is_open', (s.ended_at IS NULL),
      'engine', public.studio_session_engine(ps.id IS NOT NULL, s.vidu_pool_key_id IS NOT NULL, s.end_reason),
      'gpu', ps.worker_id
    ) AS x
    FROM public.studio_sessions s
    LEFT JOIN public.platform_sessions ps
      ON ps.end_user_ref = s.session_id AND ps.company_id = 'e117e000-0000-4000-8000-000000000001'
    WHERE s.api_key_id = p_key_id
  ) q;

  SELECT COALESCE(jsonb_agg(y ORDER BY y->>'minted_at' DESC), '[]'::jsonb)
    INTO v_mints
  FROM (
    SELECT jsonb_build_object(
      'id', m.id,
      'minted_at', m.minted_at,
      'expires_at', m.expires_at,
      'ok', m.ok,
      'reason', m.reason,
      'linked_session_id', m.linked_session_id,
      'settled_at', m.settled_at,
      'penalty_ms', GREATEST(COALESCE(m.penalty_ms, 0), 0),
      'penalty_reason', m.penalty_reason,
      'admin_debited_ms', COALESCE(m.admin_debited_ms, 0)
    ) AS y
    FROM public.studio_credential_mints m
    WHERE m.api_key_id = p_key_id
  ) q2;

  -- Time-debt collections attributed to this specific key (from
  -- collect_studio_time_debt's per-key breakdown), plus any of this
  -- user's debt still outstanding and armed to silently debit whichever
  -- key next gains balance. This is the piece that was previously
  -- invisible here — a remaining_ms drop with zero matching session or
  -- mint row almost always traces back to one of these two.
  SELECT jsonb_build_object(
    'collected', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'collected_at', al.created_at,
               'taken_ms', (elem->>'taken_ms')::bigint,
               'debt_id', elem->>'debt_id'
             ) ORDER BY al.created_at DESC)
      FROM public.admin_audit_logs al,
           LATERAL jsonb_array_elements(COALESCE(al.metadata->'per_key', '[]'::jsonb)) elem
      WHERE al.action = 'studio_time_debt_collected'
        AND (elem->>'key_id')::uuid = p_key_id
    ), '[]'::jsonb),
    'outstanding_ms', COALESCE((
      SELECT SUM(GREATEST(owed_ms - COALESCE(settled_ms, 0), 0))
      FROM public.studio_time_debts
      WHERE user_id = v_user_id AND settled_at IS NULL
    ), 0),
    'outstanding_detail', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'created_at', created_at, 'owed_ms', owed_ms,
               'settled_ms', COALESCE(settled_ms, 0), 'reason', reason
             ) ORDER BY created_at)
      FROM public.studio_time_debts
      WHERE user_id = v_user_id AND settled_at IS NULL
    ), '[]'::jsonb)
  ) INTO v_debts;

  RETURN jsonb_build_object('key', v_key, 'sessions', v_sessions, 'mints', v_mints, 'debts', v_debts);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_key_activity_engines(p_days integer DEFAULT 90)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_since timestamptz := now() - make_interval(days => p_days);
  v_keys jsonb;
  v_summary jsonb;
BEGIN
  IF NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'sec_admin') OR public.has_role(auth.uid(), 'moderator')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  -- Per key, over its whole life like the other columns of the list.
  WITH s AS (
    SELECT ss.api_key_id, ss.started_at, ss.end_reason,
           public.studio_session_engine(ps.id IS NOT NULL, ss.vidu_pool_key_id IS NOT NULL, ss.end_reason) AS engine
      FROM public.studio_sessions ss
      LEFT JOIN public.platform_sessions ps
        ON ps.end_user_ref = ss.session_id AND ps.company_id = 'e117e000-0000-4000-8000-000000000001'
     WHERE ss.api_key_id IS NOT NULL
  ), a AS (
    SELECT api_key_id,
           (array_agg(engine ORDER BY started_at DESC) FILTER (WHERE engine IS NOT NULL))[1] AS last_engine,
           count(*) FILTER (WHERE engine = 'elite') AS elite_sessions,
           count(*) FILTER (WHERE end_reason = 'start_failed') AS failed_starts
      FROM s GROUP BY api_key_id
  ), w AS (
    SELECT api_key_id, count(*) AS waits FROM public.studio_credential_mints
     WHERE NOT ok AND reason = 'no_shared_key_available' AND api_key_id IS NOT NULL GROUP BY api_key_id
  )
  SELECT COALESCE(jsonb_object_agg(COALESCE(a.api_key_id, w.api_key_id), jsonb_build_object(
           'last_engine', a.last_engine, 'elite_sessions', COALESCE(a.elite_sessions, 0),
           'failed_starts', COALESCE(a.failed_starts, 0), 'waits', COALESCE(w.waits, 0))), '{}'::jsonb)
    INTO v_keys FROM a FULL JOIN w ON w.api_key_id = a.api_key_id;

  SELECT jsonb_build_object(
    'active_provider', (SELECT active_provider FROM public.studio_pricing_config WHERE id = true),
    'elite_sessions', e.n, 'elite_ms', e.ms,
    'failed_starts', (SELECT count(*) FROM public.studio_sessions WHERE end_reason = 'start_failed' AND started_at >= v_since),
    'waits', (SELECT count(*) FROM public.studio_credential_mints
               WHERE NOT ok AND reason = 'no_shared_key_available' AND minted_at >= v_since),
    'gpu_start_s', (SELECT round(avg(extract(epoch FROM ready_at - started_at))) FROM public.platform_workers
                     WHERE managed AND ready_at IS NOT NULL AND started_at >= v_since),
    'gpus_rented', (SELECT count(*) FROM public.platform_workers WHERE managed AND started_at >= v_since),
    'gpu_rented_ms', (SELECT COALESCE(round(sum(extract(epoch FROM COALESCE(removed_at, now()) - started_at)) * 1000), 0)
                        FROM public.platform_workers WHERE managed AND started_at >= v_since))
    INTO v_summary
    FROM (SELECT count(*) AS n,
                 COALESCE(sum(CASE WHEN ss.ended_at IS NULL THEN floor(extract(epoch FROM now() - ss.started_at) * 1000)
                                   ELSE GREATEST(COALESCE(ss.duration_ms, 0), 0) END), 0)::bigint AS ms
            FROM public.studio_sessions ss
            JOIN public.platform_sessions ps
              ON ps.end_user_ref = ss.session_id AND ps.company_id = 'e117e000-0000-4000-8000-000000000001'
           WHERE ss.started_at >= v_since) e;

  RETURN jsonb_build_object('summary', v_summary, 'keys', v_keys);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_key_activity_engines(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_key_activity_engines(integer) TO authenticated;
