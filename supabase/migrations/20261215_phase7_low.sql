-- Phase 7: Low-priority doable schema (REQ-53/54/58/73/75/138/144)
-- Apply in Supabase SQL Editor if migration runner is not used.

-- REQ-53 / REQ-54: dating-scan EDD + birth plan + Td history on pregnancy
ALTER TABLE public.anc_pregnancies
  ADD COLUMN IF NOT EXISTS edd_source text,
  ADD COLUMN IF NOT EXISTS dating_scan_date date,
  ADD COLUMN IF NOT EXISTS dating_scan_ga_weeks numeric,
  ADD COLUMN IF NOT EXISTS birth_plan_facility text,
  ADD COLUMN IF NOT EXISTS birth_plan_transport text,
  ADD COLUMN IF NOT EXISTS birth_plan_companion text,
  ADD COLUMN IF NOT EXISTS birth_plan_emergency_funds text,
  ADD COLUMN IF NOT EXISTS td_history jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.anc_pregnancies.edd_source IS 'lmp | dating_scan | manual';
COMMENT ON COLUMN public.anc_pregnancies.td_history IS 'Array of {dose_no, given_date, notes} for Td/TT';

-- REQ-58: PNC wound check
ALTER TABLE public.pnc_visits
  ADD COLUMN IF NOT EXISTS wound_check text;

-- REQ-73: FP pregnancy check on late return
ALTER TABLE public.fp_encounters
  ADD COLUMN IF NOT EXISTS pregnancy_check text;

COMMENT ON COLUMN public.fp_encounters.pregnancy_check IS 'yes_pregnant | not_pregnant | refused | na';

-- REQ-75: estimated age registration
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS dob_estimated boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS estimated_age_years integer;

-- REQ-138: ICU equipment asset status (name → in_use|free|faulty)
ALTER TABLE public.icu_beds
  ADD COLUMN IF NOT EXISTS equipment_status jsonb NOT NULL DEFAULT '{}'::jsonb;
