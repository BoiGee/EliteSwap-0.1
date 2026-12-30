-- The paid trial lasts 10 minutes while our own engine is the default provider, otherwise 4.
-- One source for the key that is issued, the site's texts and the emails. Keys already issued
-- keep the time they were sold with.
CREATE OR REPLACE FUNCTION public.trial_minutes()
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM public.studio_pricing_config WHERE id = true AND active_provider = 'elite')
              THEN 10 ELSE 4 END;
$$;
REVOKE ALL ON FUNCTION public.trial_minutes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.trial_minutes() TO anon, authenticated, service_role;

-- As before, with the length from trial_minutes().
CREATE OR REPLACE FUNCTION public.assign_trial_key_from_purchase(p_purchase_id uuid)
 RETURNS TABLE(api_key_id uuid, api_key text, expires_at timestamp with time zone, duration_ms bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_purchase   public.trial_purchases%ROWTYPE;
  v_pool_key_id uuid;
  v_new_api_key public.api_keys%ROWTYPE;
  v_short_key  text;
  v_duration   constant bigint := public.trial_minutes() * 60000;
  v_used_count int;
  v_next_session int;
  v_attempt int;
BEGIN
  SELECT * INTO v_purchase FROM public.trial_purchases WHERE id = p_purchase_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Trial purchase % not found', p_purchase_id USING ERRCODE = 'P0002';
  END IF;
  IF v_purchase.status <> 'confirmed' THEN
    RAISE EXCEPTION 'Trial purchase % not confirmed', p_purchase_id USING ERRCODE = '22023';
  END IF;

  -- Serialize concurrent assignment attempts for the same user so the
  -- 2-trial cap below can't be raced by two purchases confirming at once.
  -- Distinct salt (82400173) from the unrelated decart-key lock namespace
  -- (71833091, see 20260715231702) so the two never collide.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_purchase.user_id::text, 82400173));

  IF v_purchase.assigned_key_id IS NOT NULL THEN
    SELECT * INTO v_new_api_key
      FROM public.api_keys
     WHERE pool_key_id = v_purchase.assigned_key_id
       AND user_id = v_purchase.user_id
     ORDER BY created_at DESC
     LIMIT 1;
    IF FOUND THEN
      api_key_id := v_new_api_key.id;
      api_key := v_new_api_key.key;
      expires_at := v_new_api_key.expires_at;
      duration_ms := v_new_api_key.remaining_ms;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  SELECT count(*) INTO v_used_count
    FROM public.trial_purchases
    WHERE user_id = v_purchase.user_id
      AND status = 'confirmed'
      AND assigned_key_id IS NOT NULL;
  IF v_used_count >= 2 THEN
    RAISE EXCEPTION 'Trial limit reached' USING ERRCODE = '42501';
  END IF;

  v_attempt := 0;
  LOOP
    v_attempt := v_attempt + 1;
    v_short_key := public.generate_short_access_key();
    BEGIN
      INSERT INTO public.free_trial_keys (api_key, claimed_by_user_id, claimed_at, trial_duration_ms)
        VALUES (v_short_key, v_purchase.user_id, now(), v_duration)
        RETURNING id INTO v_pool_key_id;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_attempt >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  INSERT INTO public.api_keys (user_id, key, label, is_active, remaining_ms, expires_at, pool_key_id)
    VALUES (
      v_purchase.user_id,
      v_short_key,
      'Trial Key',
      true,
      v_duration,
      NULL,
      v_pool_key_id
    )
    RETURNING * INTO v_new_api_key;

  SELECT COALESCE(MAX(session_number), 0) + 1 INTO v_next_session
    FROM public.free_trial_assignments WHERE user_id = v_purchase.user_id;
  IF v_next_session > 2 THEN v_next_session := 2; END IF;

  INSERT INTO public.free_trial_assignments (user_id, free_trial_key_id, api_key_record_id, session_number)
    VALUES (v_purchase.user_id, v_pool_key_id, v_new_api_key.id, v_next_session)
    ON CONFLICT (user_id, session_number) DO NOTHING;

  UPDATE public.trial_purchases
    SET assigned_key_id = v_pool_key_id,
        updated_at = now()
    WHERE id = p_purchase_id;

  api_key_id := v_new_api_key.id;
  api_key := v_new_api_key.key;
  expires_at := v_new_api_key.expires_at;
  duration_ms := v_duration;
  RETURN NEXT;
END;
$function$;

-- As in 20261228180000, but people with a paid trial can also have a GPU started for them.
CREATE OR REPLACE FUNCTION public.elite_engine_state()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
          AND (k.label = 'Trial Key' -- the paid trial
            OR (k.pool_key_id IS NULL AND COALESCE(k.label, '') NOT ILIKE 'free trial%' AND COALESCE(k.label, '') NOT ILIKE 'trial%')))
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
$function$;
