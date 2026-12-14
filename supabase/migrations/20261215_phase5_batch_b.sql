-- Phase 5 Batch B: general wards (REQ-45), ICU chart/MAR/EWS (131-133), expected arrivals (142), admin co-sign (180)
-- Date: 2026-12-15

-- REQ-45: general ward beds + admissions (outside maternity)
CREATE TABLE IF NOT EXISTS public.ward_beds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ward_code text NOT NULL,
  ward_name text NOT NULL,
  bed_code text NOT NULL,
  status text NOT NULL DEFAULT 'free' CHECK (status IN ('free', 'occupied', 'blocked', 'cleaning')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (ward_code, bed_code)
);

CREATE TABLE IF NOT EXISTS public.ward_admissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  bed_id uuid REFERENCES public.ward_beds(id) ON DELETE SET NULL,
  ward_code text,
  bed_code text,
  admitted_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  admitted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  source_module text,
  source_id text,
  diagnosis text,
  status text NOT NULL DEFAULT 'admitted' CHECK (status IN ('admitted', 'discharged', 'transferred', 'cancelled')),
  discharged_at timestamptz,
  discharge_summary text,
  invoice_id uuid,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS ward_admissions_status_idx ON public.ward_admissions (status, admitted_at DESC);
CREATE INDEX IF NOT EXISTS ward_admissions_patient_idx ON public.ward_admissions (patient_id);

-- Seed default general ward beds G1–G8 if empty
INSERT INTO public.ward_beds (ward_code, ward_name, bed_code, status)
SELECT 'GEN', 'General ward', b, 'free'
FROM (VALUES ('G1'),('G2'),('G3'),('G4'),('G5'),('G6'),('G7'),('G8')) AS t(b)
WHERE NOT EXISTS (SELECT 1 FROM public.ward_beds LIMIT 1);

REVOKE ALL ON TABLE public.ward_beds FROM anon, authenticated;
REVOKE ALL ON TABLE public.ward_admissions FROM anon, authenticated;
GRANT ALL ON TABLE public.ward_beds TO service_role;
GRANT ALL ON TABLE public.ward_admissions TO service_role;

-- REQ-131/133: extend existing ICU monitoring (icu_patient_monitoring) with chart fields
ALTER TABLE public.icu_patient_monitoring
  ADD COLUMN IF NOT EXISTS gcs_eye int,
  ADD COLUMN IF NOT EXISTS gcs_verbal int,
  ADD COLUMN IF NOT EXISTS gcs_motor int,
  ADD COLUMN IF NOT EXISTS fluid_in_ml numeric,
  ADD COLUMN IF NOT EXISTS fluid_out_ml numeric,
  ADD COLUMN IF NOT EXISTS ventilator_mode text,
  ADD COLUMN IF NOT EXISTS ventilator_fio2 numeric,
  ADD COLUMN IF NOT EXISTS ventilator_peep numeric,
  ADD COLUMN IF NOT EXISTS ews_score int,
  ADD COLUMN IF NOT EXISTS ews_alerted_at timestamptz;

-- REQ-132: ICU medication administration record
CREATE TABLE IF NOT EXISTS public.icu_mar_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admission_record_id uuid,
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  medicine_name text NOT NULL,
  dose text,
  route text,
  given_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  given_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  high_risk boolean NOT NULL DEFAULT false,
  double_check_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  double_check_at timestamptz,
  prescription_id uuid,
  notes text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS icu_mar_patient_idx ON public.icu_mar_entries (patient_id, given_at DESC);
REVOKE ALL ON TABLE public.icu_mar_entries FROM anon, authenticated;
GRANT ALL ON TABLE public.icu_mar_entries TO service_role;

-- REQ-180: admin co-confirmation on ICU bed/charge changes
ALTER TABLE public.icu_admission_records
  ADD COLUMN IF NOT EXISTS admin_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS admin_confirmed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS nurse_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS nurse_confirmed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS bed_charge_invoice_id uuid;

-- REQ-142: external referral-in intake on labour board
CREATE TABLE IF NOT EXISTS public.maternity_referral_ins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  mother_name text NOT NULL,
  phone text,
  referring_facility text,
  reason text,
  edd date,
  blood_group text,
  status text NOT NULL DEFAULT 'expected' CHECK (status IN ('expected', 'arrived', 'admitted', 'cancelled')),
  notes text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

REVOKE ALL ON TABLE public.maternity_referral_ins FROM anon, authenticated;
GRANT ALL ON TABLE public.maternity_referral_ins TO service_role;

-- REQ-97/98: doctor ack on sent lab results
ALTER TABLE public.lab_orders
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz,
  ADD COLUMN IF NOT EXISTS acknowledged_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS released_to_patient_at timestamptz,
  ADD COLUMN IF NOT EXISTS release_hold_reason text;

COMMENT ON COLUMN public.lab_orders.acknowledged_at IS 'REQ-98: requesting clinician acknowledged the sent result';
COMMENT ON COLUMN public.lab_orders.released_to_patient_at IS 'REQ-107: clinician released sensitive/critical result to patient portal';
