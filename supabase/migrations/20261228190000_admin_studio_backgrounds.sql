-- The Studio shows the background panel to admins on any key, and the session functions allow it,
-- but saving a background still needed a Professional or Enterprise plan. Let admins save too.
ALTER POLICY "own studio background insert" ON storage.objects
  WITH CHECK (
    bucket_id = 'studio-backgrounds'
    AND (storage.foldername(name))[1] = auth.uid()::text
    AND (public.user_has_pro_plan(auth.uid()) OR public.has_role(auth.uid(), 'admin'::public.app_role))
  );

ALTER POLICY "users manage own backgrounds" ON public.studio_backgrounds
  WITH CHECK (
    auth.uid() = user_id
    AND (public.user_has_pro_plan(auth.uid()) OR public.has_role(auth.uid(), 'admin'::public.app_role))
  );
