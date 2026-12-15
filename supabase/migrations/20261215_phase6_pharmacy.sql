-- Phase 6 Pharmacy Medium backlog: REQ-9, 10, 32, 33, 68, 69, 168
-- Date: 2026-12-15

-- REQ-33: fixed base units on catalogue items
ALTER TABLE public.medicines
  ADD COLUMN IF NOT EXISTS base_unit text,
  ADD COLUMN IF NOT EXISTS units_per_pack numeric(12,2) DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_controlled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS requires_cold_chain boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS aliases text[] NOT NULL DEFAULT '{}';

UPDATE public.medicines
SET base_unit = COALESCE(NULLIF(base_unit, ''), unit::text, 'Tablets')
WHERE base_unit IS NULL OR base_unit = '';

COMMENT ON COLUMN public.medicines.base_unit IS
  'REQ-33: canonical dispense unit (tablet, ml, dose) independent of pack';
COMMENT ON COLUMN public.medicines.units_per_pack IS
  'REQ-33: how many base units in one pack/vial/bottle';
COMMENT ON COLUMN public.medicines.is_controlled IS
  'REQ-69: controlled substance — movements go to controlled register';
COMMENT ON COLUMN public.medicines.requires_cold_chain IS
  'REQ-69: cold-chain monitored item';
COMMENT ON COLUMN public.medicines.aliases IS
  'REQ-32: alternate names for shared catalogue search (Pharmacy + FP)';

-- REQ-9: pharmacist review + query/return message on prescriptions
ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS pharmacist_reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS pharmacist_reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pharmacist_review_notes text,
  ADD COLUMN IF NOT EXISTS interaction_warnings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS interaction_ack_at timestamptz,
  ADD COLUMN IF NOT EXISTS interaction_ack_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS query_message text,
  ADD COLUMN IF NOT EXISTS queried_at timestamptz,
  ADD COLUMN IF NOT EXISTS queried_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

-- REQ-10: DTG + iron counselling audit
ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS dtg_iron_counselled_at timestamptz,
  ADD COLUMN IF NOT EXISTS dtg_iron_counselled_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS dtg_iron_counsel_notes text;

-- REQ-9 AC9.3: suggested substitute on OOS items
ALTER TABLE public.prescription_items
  ADD COLUMN IF NOT EXISTS suggested_substitute_id uuid REFERENCES public.medicines(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS owed_qty numeric(12,2);

UPDATE public.prescription_items
SET owed_qty = GREATEST(0, COALESCE(quantity, 0) - COALESCE(qty_dispensed, 0))
WHERE status IN ('partial', 'out_of_stock', 'prescribed', 'ready')
  AND (owed_qty IS NULL);

-- Seed common interaction pairs (warn policy — acknowledge before dispense)
CREATE TABLE IF NOT EXISTS public.drug_interaction_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_a_pattern text NOT NULL,
  drug_b_pattern text NOT NULL,
  severity text NOT NULL DEFAULT 'warn' CHECK (severity IN ('info', 'warn', 'critical')),
  message text NOT NULL,
  counselling text,
  hard_block boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE UNIQUE INDEX IF NOT EXISTS drug_interaction_rules_pair_uidx
  ON public.drug_interaction_rules (lower(drug_a_pattern), lower(drug_b_pattern));

INSERT INTO public.drug_interaction_rules (drug_a_pattern, drug_b_pattern, severity, message, counselling, hard_block)
SELECT v.drug_a_pattern, v.drug_b_pattern, v.severity, v.message, v.counselling, v.hard_block
FROM (VALUES
  (
    'dolutegravir|dtg',
    'iron|ferrous|folate|fe\b',
    'warn',
    'DTG + iron/folate: separate doses by at least 2–6 hours',
    'Counsel: take DTG either 2 hours before or 6 hours after iron/calcium products.',
    false
  ),
  (
    'warfarin',
    'aspirin|ibuprofen|nsaid',
    'warn',
    'Anticoagulant + NSAID/aspirin increases bleeding risk',
    'Counsel on bleeding signs; consider alternative analgesic.',
    false
  ),
  (
    'metronidazole',
    'alcohol|ethanol',
    'warn',
    'Metronidazole + alcohol: disulfiram-like reaction',
    'Advise no alcohol during course and 48h after.',
    false
  )
) AS v(drug_a_pattern, drug_b_pattern, severity, message, counselling, hard_block)
WHERE NOT EXISTS (
  SELECT 1 FROM public.drug_interaction_rules r
  WHERE lower(r.drug_a_pattern) = lower(v.drug_a_pattern)
    AND lower(r.drug_b_pattern) = lower(v.drug_b_pattern)
);

COMMENT ON TABLE public.drug_interaction_rules IS
  'REQ-9/10: pattern-based interaction rules (warn by default; hard_block optional)';

REVOKE ALL ON TABLE public.drug_interaction_rules FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.drug_interaction_rules TO service_role;

-- REQ-69: controlled-drug register
CREATE TABLE IF NOT EXISTS public.controlled_drug_register (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  medicine_id uuid NOT NULL REFERENCES public.medicines(id) ON DELETE RESTRICT,
  batch_id uuid REFERENCES public.medicine_batches(id) ON DELETE SET NULL,
  movement_type text NOT NULL CHECK (movement_type IN ('receive', 'dispense', 'adjust', 'expire', 'dispose', 'requisition_out', 'requisition_in')),
  quantity numeric(12,2) NOT NULL,
  balance_after numeric(12,2),
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  prescription_id uuid REFERENCES public.prescriptions(id) ON DELETE SET NULL,
  witness_name text,
  reason text,
  recorded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS controlled_drug_register_med_idx
  ON public.controlled_drug_register (medicine_id, created_at DESC);

COMMENT ON TABLE public.controlled_drug_register IS
  'REQ-69: controlled-drug register with witness/reason trail';

REVOKE ALL ON TABLE public.controlled_drug_register FROM anon, authenticated;
GRANT ALL ON TABLE public.controlled_drug_register TO service_role;

-- REQ-69: cold-chain log
CREATE TABLE IF NOT EXISTS public.cold_chain_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  location text NOT NULL DEFAULT 'pharmacy_fridge',
  recorded_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  temperature_c numeric(5,2) NOT NULL,
  in_range boolean NOT NULL DEFAULT true,
  notes text,
  recorded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS cold_chain_logs_at_idx
  ON public.cold_chain_logs (recorded_at DESC);

COMMENT ON TABLE public.cold_chain_logs IS
  'REQ-69: pharmacy cold-chain temperature log';

REVOKE ALL ON TABLE public.cold_chain_logs FROM anon, authenticated;
GRANT ALL ON TABLE public.cold_chain_logs TO service_role;

-- REQ-69: expiry disposal register (beyond ad-hoc expire adjust)
CREATE TABLE IF NOT EXISTS public.disposal_register (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  medicine_id uuid NOT NULL REFERENCES public.medicines(id) ON DELETE RESTRICT,
  batch_id uuid REFERENCES public.medicine_batches(id) ON DELETE SET NULL,
  quantity numeric(12,2) NOT NULL,
  reason text NOT NULL,
  method text,
  witnessed_by text,
  stock_movement_id uuid REFERENCES public.stock_movements(id) ON DELETE SET NULL,
  disposed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  disposed_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS disposal_register_at_idx
  ON public.disposal_register (disposed_at DESC);

COMMENT ON TABLE public.disposal_register IS
  'REQ-69: formal expiry/damaged disposal register';

REVOKE ALL ON TABLE public.disposal_register FROM anon, authenticated;
GRANT ALL ON TABLE public.disposal_register TO service_role;

-- REQ-69: unit requisitions
CREATE TABLE IF NOT EXISTS public.stock_requisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_unit text NOT NULL,
  to_unit text NOT NULL DEFAULT 'pharmacy',
  medicine_id uuid NOT NULL REFERENCES public.medicines(id) ON DELETE RESTRICT,
  quantity_requested numeric(12,2) NOT NULL,
  quantity_issued numeric(12,2) DEFAULT 0,
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'issued', 'rejected', 'cancelled')),
  notes text,
  requested_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  issued_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS stock_requisitions_status_idx
  ON public.stock_requisitions (status, created_at DESC);

COMMENT ON TABLE public.stock_requisitions IS
  'REQ-69: ward/unit stock requisitions against pharmacy catalogue';

REVOKE ALL ON TABLE public.stock_requisitions FROM anon, authenticated;
GRANT ALL ON TABLE public.stock_requisitions TO service_role;

-- REQ-168: allow pharmacy + lab clinics on shared appointments
DO $$
DECLARE
  conname text;
BEGIN
  SELECT c.conname INTO conname
  FROM pg_constraint c
  JOIN pg_class t ON c.conrelid = t.oid
  JOIN pg_namespace n ON t.relnamespace = n.oid
  WHERE n.nspname = 'public'
    AND t.relname = 'appointments'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%clinic%';
  IF conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.appointments DROP CONSTRAINT %I', conname);
  END IF;
END $$;

ALTER TABLE public.appointments
  ADD CONSTRAINT appointments_clinic_check
  CHECK (
    clinic IS NULL OR clinic IN (
      'opd', 'anc', 'pnc', 'immunization', 'fp', 'hiv', 'pharmacy', 'lab'
    )
  );
