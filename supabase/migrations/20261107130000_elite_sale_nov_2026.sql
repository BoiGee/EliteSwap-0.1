-- Elite Sale, Nov 2026: 10% Basic, 15% Professional, 20% Enterprise, monthly and annual,
-- from launch until Sat 21 Nov 2026 23:59:59 GMT. Ends automatically.
INSERT INTO public.plan_promotions (plan_id, percent_off, starts_at, ends_at, label)
SELECT p.id,
       CASE p.name WHEN 'Basic' THEN 10 WHEN 'Professional' THEN 15 WHEN 'Enterprise' THEN 20 END,
       now(),
       '2026-11-22 00:00:00+00',
       'Elite Sale'
  FROM public.pricing_plans p
 WHERE p.name IN ('Basic', 'Professional', 'Enterprise')
   AND NOT EXISTS (
     SELECT 1 FROM public.plan_promotions pr
      WHERE pr.plan_id = p.id AND pr.ends_at = '2026-11-22 00:00:00+00'
   );
