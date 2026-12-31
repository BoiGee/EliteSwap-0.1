-- The waiting time shown in the Studio is the average of ready_at - started_at. ready_at was only set by
-- platform_scale, once a minute and only for a free GPU, so a customer who connected first delayed it
-- until their session ended. Record it the moment a GPU first reports ready.
CREATE OR REPLACE FUNCTION public.platform_worker_first_ready()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.ready_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.platform_worker_first_ready() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS platform_worker_first_ready ON public.platform_workers;
CREATE TRIGGER platform_worker_first_ready BEFORE UPDATE ON public.platform_workers
  FOR EACH ROW WHEN (NEW.managed AND NEW.ready AND NEW.ready_at IS NULL)
  EXECUTE FUNCTION public.platform_worker_first_ready();

-- Past GPUs: they were ready no later than their first session.
UPDATE public.platform_workers w SET ready_at = s.first_at
  FROM (SELECT worker_id, min(created_at) AS first_at FROM public.platform_sessions GROUP BY worker_id) s
 WHERE s.worker_id = w.id AND w.managed AND w.ready_at > s.first_at;
