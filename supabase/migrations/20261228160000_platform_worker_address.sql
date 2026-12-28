-- Rented GPUs get a new address each time, so a worker registers its own
-- address and the video relay that runs beside it.
alter table public.platform_workers
  add column turn_url text check (turn_url ~ '^turns?:[A-Za-z0-9.-]+:[0-9]{1,5}\?transport=tcp$');

create function public.platform_worker_register(p_worker text, p_secret_hash text, p_url text, p_turn_url text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  update public.platform_workers set url = p_url, turn_url = p_turn_url, ready = false
    where id = p_worker and secret_hash = p_secret_hash and enabled;
  if not found then return jsonb_build_object('error', 'invalid_worker'); end if;
  return jsonb_build_object('registered', true);
end $$;
revoke execute on function public.platform_worker_register(text, text, text, text) from public, anon, authenticated;
grant execute on function public.platform_worker_register(text, text, text, text) to service_role;

-- Same as before, but also returns the worker's relay address.
create or replace function public.platform_create_session(
  p_key_hash text, p_profile text, p_origin text, p_end_user_ref text, p_declaration jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a jsonb; c public.platform_companies; w public.platform_workers; s public.platform_sessions; left_seconds bigint;
begin
  a := public.platform_authenticate(p_key_hash);
  if a ? 'error' then return a; end if;
  -- One create at a time per company keeps the limits below exact.
  select * into c from public.platform_companies where id = (a->>'company_id')::uuid for update;
  if c.identity_check in ('company', 'end_user') and c.verified_at is null then
    return jsonb_build_object('error', 'company_not_verified');
  end if;
  if c.identity_check = 'end_user' and coalesce(p_declaration->>'end_user_verification', '') = '' then
    return jsonb_build_object('error', 'end_user_verification_required');
  end if;
  if (p_declaration->'consent') is distinct from 'true'::jsonb then
    return jsonb_build_object('error', 'consent_required');
  end if;
  if c.consent_mode = 'attest_with_record' and coalesce(p_declaration->>'consent_record', '') = '' then
    return jsonb_build_object('error', 'consent_record_required');
  end if;
  if not (p_origin = any (c.allowed_origins)) then
    return jsonb_build_object('error', 'origin_not_allowed');
  end if;

  perform public.platform_expire_sessions();
  if (select count(*) from public.platform_sessions where company_id = c.id and status <> 'ended') >= c.max_concurrent then
    return jsonb_build_object('error', 'too_many_sessions');
  end if;
  left_seconds := c.monthly_minute_limit::bigint * 60 - public.platform_seconds_used(c.id);
  if left_seconds < 10 then return jsonb_build_object('error', 'monthly_limit_reached'); end if;

  select * into w from public.platform_workers pw
    where pw.enabled and pw.ready and pw.profile = p_profile and pw.last_seen_at > now() - interval '30 seconds'
      and not exists (select 1 from public.platform_sessions o where o.worker_id = pw.id and o.status <> 'ended')
    order by pw.last_seen_at desc limit 1 for update skip locked;
  if not found then return jsonb_build_object('error', 'no_capacity'); end if;

  update public.platform_workers set ready = false where id = w.id;
  insert into public.platform_sessions (company_id, key_id, worker_id, profile, origin, end_user_ref, declaration, ai_label, max_seconds, reserved_until)
    values (c.id, (a->>'key_id')::uuid, w.id, p_profile, p_origin, p_end_user_ref, p_declaration, c.ai_label,
            least(c.max_session_seconds::bigint, left_seconds)::int, now() + interval '60 seconds')
    returning * into s;
  return jsonb_build_object('session_id', s.id, 'worker_id', w.id, 'worker_url', w.url, 'turn_url', w.turn_url,
    'signing_key', w.secret_hash, 'max_seconds', s.max_seconds, 'ai_label', s.ai_label, 'expires_at', extract(epoch from s.reserved_until)::bigint);
exception when unique_violation then
  -- Another company claimed this worker in the same instant.
  return jsonb_build_object('error', 'no_capacity');
end $$;
