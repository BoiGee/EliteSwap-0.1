-- Trials carry a watermark and paid plans don't: say so on every priced plan. Third in the list, because
-- resellers' offers show only the first four features.
UPDATE public.pricing_plans
   SET features = features[1:2] || ARRAY['No watermark'] || features[3:]
 WHERE price_usd > 0 AND is_active AND NOT ('No watermark' = ANY (features));
