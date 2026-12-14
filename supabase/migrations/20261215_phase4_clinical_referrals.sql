-- Phase 4 REQ-2: clinical doctor referral inbox (ANC/PNC → OPD/doctor).
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor (service_role / migrations).

CREATE TABLE IF NOT EXISTS public.clinical_referrals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  sender_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  sender_role text,
  source_module text NOT NULL
    CHECK (source_module IN ('anc', 'pnc', 'maternity', 'opd', 'other')),
  source_record_type text,
  source_record_id uuid,
  reason text NOT NULL,
  urgency text NOT NULL DEFAULT 'urgent'
    CHECK (urgency IN ('routine', 'urgent', 'emergency')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'in_review', 'completed', 'cancelled')),
  outcome text,
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  accepted_at timestamptz,
  completed_at timestamptz,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS clinical_referrals_inbox_idx
  ON public.clinical_referrals (status, urgency, created_at DESC);

CREATE INDEX IF NOT EXISTS clinical_referrals_patient_idx
  ON public.clinical_referrals (patient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS clinical_referrals_source_idx
  ON public.clinical_referrals (source_module, source_record_id);

COMMENT ON TABLE public.clinical_referrals IS
  'REQ-2 doctor referral inbox: ANC/PNC (and others) → OPD/doctor accept / in-review / complete with outcome';

ALTER TABLE public.clinical_referrals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.clinical_referrals FROM anon, authenticated;
GRANT ALL ON TABLE public.clinical_referrals TO service_role;
