-- Automatic GPUs: rent the cheaper RTX PRO 6000 first, and an H100 when none is free.
-- Measured 2026-12-30: 15.6 fps and about 1.0 s delay, against 16 fps and 0.9 s on the H100.
ALTER TABLE public.platform_scaling
  ADD COLUMN IF NOT EXISTS backup_gpu_id text DEFAULT 'NVIDIA H100 80GB HBM3',
  ALTER COLUMN gpu_id SET DEFAULT 'NVIDIA RTX PRO 6000 Blackwell Server Edition';
UPDATE public.platform_scaling SET gpu_id = 'NVIDIA RTX PRO 6000 Blackwell Server Edition' WHERE id = true;
