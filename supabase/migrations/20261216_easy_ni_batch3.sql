-- Easy NI Batch 3 — REQ-85 / 86 / 88 / 90
-- known_as + name_history on profiles; twin_index on newborns.
-- Apply in Supabase SQL Editor if migration runner is not used.

-- REQ-88: other names / known as + simple name history
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS known_as text,
  ADD COLUMN IF NOT EXISTS name_history jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.profiles.known_as IS
  'Other name / “known as” alias shown on patient header and optional search (REQ-88)';
COMMENT ON COLUMN public.profiles.name_history IS
  'Prior legal/display names: [{full_name, changed_at, changed_by}] (REQ-88)';

-- REQ-90: twin label without conflicting CH/patient IDs
ALTER TABLE public.newborns
  ADD COLUMN IF NOT EXISTS twin_index smallint;

COMMENT ON COLUMN public.newborns.twin_index IS
  '1 or 2 (Twin 1 / Twin 2) when multiple live births; same baby patient_id / MRN kept on rename (REQ-90)';
