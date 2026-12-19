-- Vidu credit monitor: admin alerts before the studio runs out of credit.
--
-- On 2026-12-18 the Vidu account behind every pool key ran out of credit and
-- the studio failed for all users for over a day before anyone noticed. The
-- check-vidu-credits edge function now reads each active pool key's balance
-- (Vidu's balance endpoint is free and starts nothing) every 5 minutes,
-- records one row per Vidu account here, and sends admins a Web Push when an
-- account drops to 10% of its credit, when it runs out, when a key is
-- rejected, and when it's topped up again.

CREATE TABLE IF NOT EXISTS public.vidu_credit_status (
  -- 'pkg:<sorted package ids>' (keys sharing a package list are one Vidu
  -- account), or 'key:<pool id>' for a key Vidu rejected.
  account_id text PRIMARY KEY,
  pool_key_ids uuid[] NOT NULL DEFAULT '{}',
  key_labels text[] NOT NULL DEFAULT '{}',
  credit_total bigint,
  credit_remain bigint,
  pct numeric,
  level text NOT NULL DEFAULT 'ok' CHECK (level IN ('ok', 'low', 'empty', 'error')),
  concurrency_limit integer,
  current_concurrency integer,
  credits_per_hour numeric,
  packages jsonb,
  error text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  -- Last level admins were alerted about, and when (for the 6-hour reminder).
  alert_level text NOT NULL DEFAULT 'ok' CHECK (alert_level IN ('ok', 'low', 'empty', 'error')),
  alerted_at timestamptz
);

-- Balance readings, for the spend rate ("about 6 h left at the last day's pace").
CREATE TABLE IF NOT EXISTS public.vidu_credit_samples (
  id bigserial PRIMARY KEY,
  account_id text NOT NULL,
  credit_remain bigint NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vidu_credit_samples_account_time
  ON public.vidu_credit_samples (account_id, checked_at DESC);

ALTER TABLE public.vidu_credit_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vidu_credit_samples ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.vidu_credit_status FROM anon, authenticated;
REVOKE ALL ON public.vidu_credit_samples FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.vidu_credit_samples_id_seq FROM anon, authenticated;
GRANT SELECT ON public.vidu_credit_status TO authenticated;
GRANT ALL ON public.vidu_credit_status TO service_role;
GRANT ALL ON public.vidu_credit_samples TO service_role;
GRANT ALL ON SEQUENCE public.vidu_credit_samples_id_seq TO service_role;

DROP POLICY IF EXISTS "Admins read vidu credit status" ON public.vidu_credit_status;
CREATE POLICY "Admins read vidu credit status" ON public.vidu_credit_status
  FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'::app_role));

-- Every 5 minutes. cron.schedule replaces a job with the same name.
SELECT cron.schedule(
  'check-vidu-credits',
  '*/5 * * * *',
  $$SELECT public.cron_invoke_edge('check-vidu-credits', '{}'::jsonb);$$
);
