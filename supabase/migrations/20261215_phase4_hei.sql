-- Phase 4 REQ-8: HEI (HIV-exposed infant) follow-up schedule + prophylaxis.
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor. Gated in app via can_access_hiv / HIV portal.

CREATE TABLE IF NOT EXISTS public.hei_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  baby_patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  mother_patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  delivery_id uuid REFERENCES public.deliveries(id) ON DELETE SET NULL,
  newborn_id uuid REFERENCES public.newborns(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'transferred', 'lost')),
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS hei_enrollments_baby_uidx
  ON public.hei_enrollments (baby_patient_id);

CREATE INDEX IF NOT EXISTS hei_enrollments_mother_idx
  ON public.hei_enrollments (mother_patient_id);

CREATE TABLE IF NOT EXISTS public.hei_test_schedule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.hei_enrollments(id) ON DELETE CASCADE,
  test_code text NOT NULL,
  label text,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'due'
    CHECK (status IN ('due', 'booked', 'done', 'missed', 'cancelled')),
  appointment_id uuid,
  result text,
  completed_at timestamptz,
  completed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hei_test_schedule_due_idx
  ON public.hei_test_schedule (status, due_date);

CREATE TABLE IF NOT EXISTS public.hei_prophylaxis_doses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES public.hei_enrollments(id) ON DELETE CASCADE,
  dose_code text NOT NULL,
  label text,
  regimen text,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'due'
    CHECK (status IN ('due', 'given', 'missed', 'cancelled')),
  given_at timestamptz,
  given_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hei_prophylaxis_due_idx
  ON public.hei_prophylaxis_doses (status, due_date);

COMMENT ON TABLE public.hei_enrollments IS 'REQ-8 HEI enrollments for babies of HIV-positive mothers';
COMMENT ON TABLE public.hei_test_schedule IS 'REQ-8 infant HIV test due schedule';
COMMENT ON TABLE public.hei_prophylaxis_doses IS 'REQ-8 infant prophylaxis dose schedule';

ALTER TABLE public.hei_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hei_test_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hei_prophylaxis_doses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hei_enrollments FROM anon, authenticated;
REVOKE ALL ON TABLE public.hei_test_schedule FROM anon, authenticated;
REVOKE ALL ON TABLE public.hei_prophylaxis_doses FROM anon, authenticated;
GRANT ALL ON TABLE public.hei_enrollments TO service_role;
GRANT ALL ON TABLE public.hei_test_schedule TO service_role;
GRANT ALL ON TABLE public.hei_prophylaxis_doses TO service_role;
