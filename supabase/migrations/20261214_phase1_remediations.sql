-- Phase 1 remediations: Rx safety fields, ambulance job-card fields, ICU handover checks.
-- Date: 2026-12-14

-- REQ-5: persist clinical safety context on prescriptions
ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS allergies text,
  ADD COLUMN IF NOT EXISTS weight_kg numeric(6,2),
  ADD COLUMN IF NOT EXISTS pregnancy_status text,
  ADD COLUMN IF NOT EXISTS key_labs jsonb DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.prescriptions.allergies IS 'Snapshot of patient allergies at prescribe time';
COMMENT ON COLUMN public.prescriptions.weight_kg IS 'Patient weight (kg) snapshot at prescribe time';
COMMENT ON COLUMN public.prescriptions.pregnancy_status IS 'Pregnancy status snapshot (e.g. pregnant / not pregnant / unknown)';
COMMENT ON COLUMN public.prescriptions.key_labs IS 'Key recent lab values snapshot (json array)';

-- REQ-125: ambulance job card clarity
ALTER TABLE public.ambulance_requests
  ADD COLUMN IF NOT EXISTS pickup_landmark text,
  ADD COLUMN IF NOT EXISTS contact_phone text,
  ADD COLUMN IF NOT EXISTS patient_condition text;

COMMENT ON COLUMN public.ambulance_requests.pickup_landmark IS 'Pick-up landmark / place description';
COMMENT ON COLUMN public.ambulance_requests.contact_phone IS 'On-scene contact phone';
COMMENT ON COLUMN public.ambulance_requests.patient_condition IS 'Brief patient condition for crew';

-- REQ-124: allow driver-facing status vocabulary on ambulances (text column; map legacy labels in app)
-- No enum change required if status is free text; document allowed values:
-- available | en_route | at_scene | transporting | at_hospital | off_duty
-- plus legacy: Available | On Duty | Maintenance | Offline

-- REQ-135: structured ICU handover confirmation
CREATE TABLE IF NOT EXISTS public.icu_handover_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admission_record_id uuid REFERENCES public.icu_admission_records(id) ON DELETE CASCADE,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN ('admit', 'transfer', 'discharge', 'step_down')),
  checklist jsonb NOT NULL DEFAULT '{}'::jsonb,
  confirmed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  confirmed_by_role text,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS icu_handover_checks_admission_idx
  ON public.icu_handover_checks (admission_record_id, event_type);

CREATE INDEX IF NOT EXISTS icu_handover_checks_patient_idx
  ON public.icu_handover_checks (patient_id);

COMMENT ON TABLE public.icu_handover_checks IS 'Structured ICU handover confirmations (actor + timestamp)';
