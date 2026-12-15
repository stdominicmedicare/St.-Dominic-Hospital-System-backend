-- Easy PARTIAL Batches 1–3 — REQ-5/17/28/38/49/59/130/146/19/180
-- Idempotent; apply in Supabase SQL Editor if migration runner is not used.

-- REQ-5: ensure prescription safety snapshot columns (also in 20261214_phase1)
ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS allergies text,
  ADD COLUMN IF NOT EXISTS weight_kg numeric(6,2),
  ADD COLUMN IF NOT EXISTS pregnancy_status text,
  ADD COLUMN IF NOT EXISTS key_labs jsonb DEFAULT '[]'::jsonb;

-- REQ-28: off-schedule VL recording metadata
ALTER TABLE public.hiv_lab_results
  ADD COLUMN IF NOT EXISTS off_schedule boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS off_schedule_reason text;

COMMENT ON COLUMN public.hiv_lab_results.off_schedule IS
  'True when VL recorded before next_vl_due (REQ-28)';
COMMENT ON COLUMN public.hiv_lab_results.off_schedule_reason IS
  'Staff reason confirming off-schedule VL (REQ-28)';

-- REQ-49: duplicate merge assignment queue
CREATE TABLE IF NOT EXISTS public.duplicate_merge_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint text,
  survivor_candidate_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  duplicate_candidate_ids uuid[] NOT NULL DEFAULT '{}',
  match_summary jsonb NOT NULL DEFAULT '[]'::jsonb,
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  due_date date,
  status text NOT NULL DEFAULT 'open',
  notes text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_duplicate_merge_cases_assigned
  ON public.duplicate_merge_cases (assigned_to, due_date)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_duplicate_merge_cases_status
  ON public.duplicate_merge_cases (status, due_date);

COMMENT ON TABLE public.duplicate_merge_cases IS
  'Records-officer assignment + due date for duplicate patient clusters (REQ-49)';

-- REQ-59: structured PNC danger checklists
ALTER TABLE public.pnc_visits
  ADD COLUMN IF NOT EXISTS mother_danger_checklist jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS newborn_danger_checklist jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.pnc_visits.mother_danger_checklist IS
  'Structured mother danger-sign ticks (REQ-59)';
COMMENT ON COLUMN public.pnc_visits.newborn_danger_checklist IS
  'Structured newborn danger-sign ticks (REQ-59)';

-- REQ-130: condition category for driver-minimized trip cards
ALTER TABLE public.ambulance_requests
  ADD COLUMN IF NOT EXISTS condition_category text;

COMMENT ON COLUMN public.ambulance_requests.condition_category IS
  'Driver-visible category: trauma|obstetric|medical|pediatric|other (REQ-130)';

-- REQ-180: audited override when dual confirm incomplete
ALTER TABLE public.icu_admission_records
  ADD COLUMN IF NOT EXISTS discharge_override_reason text,
  ADD COLUMN IF NOT EXISTS discharge_override_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discharge_override_at timestamptz;

COMMENT ON COLUMN public.icu_admission_records.discharge_override_reason IS
  'Audited reason when discharge/bed change proceeds without both nurse+admin confirms (REQ-180)';
