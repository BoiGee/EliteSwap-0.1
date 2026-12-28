-- Elite Swap developer API: companies, keys, GPU workers, sessions and usage.
-- Everything is prefixed platform_ to stay apart from the studio's api_keys and
-- studio_sessions. Only the service role can touch it; keys are stored as hashes.

create table public.platform_companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 200),
  status text not null default 'pending' check (status in ('pending', 'active', 'suspended')),
  -- Strictness settings, chosen per company by the operator.
  consent_mode text not null default 'attest' check (consent_mode in ('attest', 'attest_with_record')),
  identity_check text not null default 'company' check (identity_check in ('none', 'company', 'end_user')),
  verified_at timestamptz,
  -- Draw a visible "AI-generated" label on the output video.
  ai_label boolean not null default true,
  max_concurrent int not null default 1 check (max_concurrent between 1 and 1000),
  monthly_minute_limit int not null default 60 check (monthly_minute_limit >= 0),
  max_session_seconds int not null default 600 check (max_session_seconds between 10 and 14400),
  requests_per_minute int not null default 60 check (requests_per_minute between 1 and 10000),
  allowed_origins text[] not null default '{}',
  created_at timestamptz not null default now()
);

create table public.platform_keys (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.platform_companies(id) on delete cascade,
  name text not null default 'default',
  key_prefix text not null,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table public.platform_workers (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  url text not null check (url ~ '^https?://'),
  secret_hash text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  profile text not null default 'standard' check (profile in ('standard', 'hd')),
  enabled boolean not null default true,
  ready boolean not null default false,
  last_seen_at timestamptz
);

create table public.platform_sessions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.platform_companies(id) on delete restrict,
  key_id uuid not null references public.platform_keys(id) on delete restrict,
  worker_id text not null references public.platform_workers(id) on delete restrict,
  profile text not null,
  status text not null default 'reserved' check (status in ('reserved', 'active', 'ended')),
  origin text not null,
  end_user_ref text,
  -- What the company declared, kept as the consent record. No images or video.
  declaration jsonb not null,
  ai_label boolean not null,
  max_seconds int not null,
  billed_seconds int not null default 0,
  end_requested boolean not null default false,
  created_at timestamptz not null default now(),
  reserved_until timestamptz not null,
  started_at timestamptz,
  last_report_at timestamptz,
  ended_at timestamptz,
  end_reason text
);
create unique index platform_one_open_session_per_worker on public.platform_sessions(worker_id) where status <> 'ended';
create index platform_sessions_company_created on public.platform_sessions(company_id, created_at);

create table public.platform_rate (
  key_id uuid not null references public.platform_keys(id) on delete cascade,
  minute timestamptz not null,
  requests int not null default 0,
  primary key (key_id, minute)
);

alter table public.platform_companies enable row level security;
alter table public.platform_keys enable row level security;
alter table public.platform_workers enable row level security;
alter table public.platform_sessions enable row level security;
alter table public.platform_rate enable row level security;
revoke all on public.platform_companies, public.platform_keys, public.platform_workers,
  public.platform_sessions, public.platform_rate from anon, authenticated;
grant all on public.platform_companies, public.platform_keys, public.platform_workers,
  public.platform_sessions, public.platform_rate to service_role;

-- Returns {company_id, key_id} or {error}. Errors are returned, not raised, so
-- the request count is kept even when the request is refused.
create function public.platform_authenticate(p_key_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare k public.platform_keys; c public.platform_companies; n int;
begin
  select * into k from public.platform_keys where key_hash = p_key_hash and revoked_at is null;
  if not found then return jsonb_build_object('error', 'invalid_key'); end if;
  select * into c from public.platform_companies where id = k.company_id;
  insert into public.platform_rate as r (key_id, minute, requests)
    values (k.id, date_trunc('minute', now()), 1)
    on conflict (key_id, minute) do update set requests = r.requests + 1 returning requests into n;
  if n = 1 then delete from public.platform_rate where key_id = k.id and minute < now() - interval '10 minutes'; end if;
  if n > c.requests_per_minute then return jsonb_build_object('error', 'rate_limited'); end if;
  update public.platform_keys set last_used_at = now() where id = k.id;
  if c.status <> 'active' then return jsonb_build_object('error', 'company_not_active'); end if;
  return jsonb_build_object('company_id', c.id, 'key_id', k.id);
end $$;

-- Close reservations nobody used and sessions whose worker went silent.
create function public.platform_expire_sessions() returns void
language sql security definer set search_path = '' as $$
  update public.platform_sessions set status = 'ended', ended_at = now(),
    end_reason = case when status = 'reserved' then 'never_started' else 'worker_lost' end
  where (status = 'reserved' and reserved_until < now())
     or (status = 'active' and last_report_at < now() - interval '90 seconds');
$$;

create function public.platform_seconds_used(p_company uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  -- Open sessions count in full, so parallel sessions cannot pass the limit.
  select coalesce(sum(case when status = 'ended' then billed_seconds else max_seconds end), 0)
  from public.platform_sessions
  where company_id = p_company and created_at >= date_trunc('month', now());
$$;

create function public.platform_create_session(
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
  return jsonb_build_object('session_id', s.id, 'worker_id', w.id, 'worker_url', w.url,
    'signing_key', w.secret_hash, 'max_seconds', s.max_seconds, 'ai_label', s.ai_label, 'expires_at', extract(epoch from s.reserved_until)::bigint);
exception when unique_violation then
  -- Another company claimed this worker in the same instant.
  return jsonb_build_object('error', 'no_capacity');
end $$;

create function public.platform_session_json(s public.platform_sessions) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('session_id', s.id, 'status', s.status, 'profile', s.profile,
    'end_user_ref', s.end_user_ref, 'billed_seconds', s.billed_seconds, 'max_seconds', s.max_seconds,
    'created_at', s.created_at, 'started_at', s.started_at, 'ended_at', s.ended_at, 'end_reason', s.end_reason);
$$;

create function public.platform_get_session(p_key_hash text, p_session uuid, p_end boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a jsonb; s public.platform_sessions;
begin
  a := public.platform_authenticate(p_key_hash);
  if a ? 'error' then return a; end if;
  perform public.platform_expire_sessions();
  select * into s from public.platform_sessions
    where id = p_session and company_id = (a->>'company_id')::uuid for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if p_end and s.status = 'reserved' then
    update public.platform_sessions set status = 'ended', ended_at = now(), end_reason = 'customer_ended'
      where id = s.id returning * into s;
  elsif p_end and s.status = 'active' then
    update public.platform_sessions set end_requested = true where id = s.id returning * into s;
  end if;
  return public.platform_session_json(s);
end $$;

create function public.platform_usage(p_key_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a jsonb; c public.platform_companies;
begin
  a := public.platform_authenticate(p_key_hash);
  if a ? 'error' then return a; end if;
  select * into c from public.platform_companies where id = (a->>'company_id')::uuid;
  return (select jsonb_build_object('month', to_char(now(), 'YYYY-MM'), 'sessions', count(*),
      'billed_seconds', coalesce(sum(billed_seconds), 0), 'monthly_second_limit', c.monthly_minute_limit::bigint * 60)
    from public.platform_sessions where company_id = c.id and created_at >= date_trunc('month', now()));
end $$;

-- Called by GPU workers. Returns {end_session: true} when the worker must stop.
create function public.platform_worker_report(
  p_worker text, p_secret_hash text, p_ready boolean, p_session uuid default null,
  p_seconds int default 0, p_ended boolean default false, p_reason text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.platform_sessions; billed int; company_ok boolean;
begin
  update public.platform_workers set last_seen_at = now(), ready = p_ready and p_session is null
    where id = p_worker and secret_hash = p_secret_hash and enabled;
  if not found then return jsonb_build_object('error', 'invalid_worker'); end if;
  perform public.platform_expire_sessions();
  if p_session is null then return jsonb_build_object('end_session', false); end if;

  select * into s from public.platform_sessions where id = p_session and worker_id = p_worker for update;
  if not found or s.status = 'ended' then return jsonb_build_object('end_session', true); end if;
  -- Never bill more than real elapsed time or the session limit, or move backwards.
  billed := least(greatest(s.billed_seconds, coalesce(p_seconds, 0)), s.max_seconds,
                  ceil(extract(epoch from now() - s.created_at))::int);
  select status = 'active' into company_ok from public.platform_companies where id = s.company_id;
  update public.platform_sessions set
    status = case when p_ended then 'ended' else 'active' end,
    billed_seconds = billed, started_at = coalesce(started_at, now()), last_report_at = now(),
    ended_at = case when p_ended then now() end,
    end_reason = case when not p_ended then null
      when not company_ok then 'company_suspended'
      when end_requested then 'customer_ended'
      when billed >= max_seconds then 'time_limit'
      else left(coalesce(p_reason, 'disconnected'), 60) end
    where id = s.id;
  return jsonb_build_object('end_session', not p_ended and (not company_ok or s.end_requested or billed >= s.max_seconds));
end $$;

revoke execute on function public.platform_authenticate(text), public.platform_expire_sessions(),
  public.platform_seconds_used(uuid), public.platform_create_session(text, text, text, text, jsonb),
  public.platform_session_json(public.platform_sessions), public.platform_get_session(text, uuid, boolean),
  public.platform_usage(text), public.platform_worker_report(text, text, boolean, uuid, int, boolean, text)
  from public, anon, authenticated;
grant execute on function public.platform_create_session(text, text, text, text, jsonb),
  public.platform_get_session(text, uuid, boolean), public.platform_usage(text),
  public.platform_worker_report(text, text, boolean, uuid, int, boolean, text) to service_role;
