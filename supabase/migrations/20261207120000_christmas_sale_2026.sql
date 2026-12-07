-- Christmas Sale 2026: 10% Basic, 15% Professional, 20% Enterprise, monthly and annual
-- (same tiers as the Nov 2026 Elite Sale). Runs from Wed 9 Dec 2026 00:00 GMT through
-- Sat 2 Jan 2027 23:59:59 GMT; it starts and ends on its own (quote_plan_price and
-- pricing_plans_public only apply a promotion inside its window).
INSERT INTO public.plan_promotions (plan_id, percent_off, starts_at, ends_at, label)
SELECT p.id,
       CASE p.name WHEN 'Basic' THEN 10 WHEN 'Professional' THEN 15 WHEN 'Enterprise' THEN 20 END,
       '2026-12-09 00:00:00+00',
       '2027-01-03 00:00:00+00',
       'Christmas Sale'
  FROM public.pricing_plans p
 WHERE p.name IN ('Basic', 'Professional', 'Enterprise')
   AND NOT EXISTS (
     SELECT 1 FROM public.plan_promotions pr
      WHERE pr.plan_id = p.id AND pr.starts_at = '2026-12-09 00:00:00+00' AND pr.ends_at = '2027-01-03 00:00:00+00'
   );
