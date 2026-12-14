-- Phase 5 Batch A: provisional Dx/Rx (REQ-11), labour stock alerts (REQ-18), dual-ID audit (REQ-84)
-- Date: 2026-12-15

-- REQ-11: provisional diagnosis when labs pending
ALTER TABLE public.opd_visits
  ADD COLUMN IF NOT EXISTS diagnosis_provisional boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS diagnosis_awaiting_lab boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.opd_visits.diagnosis_provisional IS
  'REQ-11: diagnosis marked provisional (e.g. malaria before lab result)';
COMMENT ON COLUMN public.opd_visits.diagnosis_awaiting_lab IS
  'REQ-11: clinician chose to wait for lab before finalising diagnosis';

-- REQ-11: provisional / awaiting-result prescriptions
ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS is_provisional boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS awaiting_lab_result boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS provisional_reason text;

COMMENT ON COLUMN public.prescriptions.is_provisional IS
  'REQ-11: prescription provisional pending lab confirmation';
COMMENT ON COLUMN public.prescriptions.awaiting_lab_result IS
  'REQ-11: clinician elected to wait for result (should not dispense until cleared)';

-- REQ-18: department-targeted stock alerts (maternity sees oxytocin / blood)
CREATE TABLE IF NOT EXISTS public.department_stock_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  department text NOT NULL,
  item_kind text NOT NULL CHECK (item_kind IN ('drug', 'blood')),
  item_key text NOT NULL,
  item_label text NOT NULL,
  quantity numeric,
  threshold numeric,
  severity text NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  message text,
  acknowledged_at timestamptz,
  acknowledged_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS department_stock_alerts_dept_idx
  ON public.department_stock_alerts (department, acknowledged_at NULLS FIRST, created_at DESC);

COMMENT ON TABLE public.department_stock_alerts IS
  'REQ-18: stock alerts routed to the department that uses the item (e.g. maternity oxytocin/blood)';

REVOKE ALL ON TABLE public.department_stock_alerts FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.department_stock_alerts TO service_role;

-- REQ-84: dual-identifier confirmation audit trail
CREATE TABLE IF NOT EXISTS public.dual_id_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  action text NOT NULL,
  module text NOT NULL,
  matched_fields text[] NOT NULL DEFAULT '{}',
  resource_type text,
  resource_id text,
  confirmed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS dual_id_confirmations_patient_idx
  ON public.dual_id_confirmations (patient_id, created_at DESC);

COMMENT ON TABLE public.dual_id_confirmations IS
  'REQ-84: audit that name + MRN/DOB were confirmed before a risky clinical action';

REVOKE ALL ON TABLE public.dual_id_confirmations FROM anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.dual_id_confirmations TO service_role;
