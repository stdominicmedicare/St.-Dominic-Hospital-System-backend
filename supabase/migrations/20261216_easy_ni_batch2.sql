-- Easy NI Batch 2 — REQ-51 / 52 / 55 / 56
-- ANC booking-test checklist, urine protein on visits, newborn care + third-stage/maternal vitals on delivery.
-- Apply in Supabase SQL Editor if migration runner is not used.

-- REQ-51: booking-test checklist on pregnancy (pending|done per item)
-- Keys: syphilis, hep_b, hiv, hb, blood_group, urine
ALTER TABLE public.anc_pregnancies
  ADD COLUMN IF NOT EXISTS booking_tests jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.anc_pregnancies.booking_tests IS
  'ANC booking-test checklist: {syphilis,hep_b,hiv,hb,blood_group,urine} → pending|done (REQ-51)';

-- REQ-52: urine protein on ANC visit (pre-eclampsia screening)
ALTER TABLE public.anc_visits
  ADD COLUMN IF NOT EXISTS urine_protein text;

COMMENT ON COLUMN public.anc_visits.urine_protein IS
  'Optional urine protein dipstick / result for pre-eclampsia screening (REQ-52)';

-- REQ-55: essential newborn care on newborn record
ALTER TABLE public.newborns
  ADD COLUMN IF NOT EXISTS vitamin_k_given boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS eye_care_given boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS breastfeeding_initiated boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS kangaroo_care boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.newborns.vitamin_k_given IS 'Essential newborn care — vitamin K (REQ-55)';
COMMENT ON COLUMN public.newborns.eye_care_given IS 'Essential newborn care — eye prophylaxis (REQ-55)';
COMMENT ON COLUMN public.newborns.breastfeeding_initiated IS 'Essential newborn care — early breastfeeding (REQ-55)';
COMMENT ON COLUMN public.newborns.kangaroo_care IS 'Essential newborn care — kangaroo mother care (REQ-55)';

-- REQ-56: third-stage management + maternal post-birth vitals on delivery
ALTER TABLE public.deliveries
  ADD COLUMN IF NOT EXISTS third_stage_oxytocin boolean,
  ADD COLUMN IF NOT EXISTS third_stage_cct boolean,
  ADD COLUMN IF NOT EXISTS third_stage_uterine_massage boolean,
  ADD COLUMN IF NOT EXISTS third_stage_notes text,
  ADD COLUMN IF NOT EXISTS mother_post_bp_systolic integer,
  ADD COLUMN IF NOT EXISTS mother_post_bp_diastolic integer,
  ADD COLUMN IF NOT EXISTS mother_post_pulse integer,
  ADD COLUMN IF NOT EXISTS mother_post_temp_c numeric(4,1);

COMMENT ON COLUMN public.deliveries.third_stage_oxytocin IS 'Active management of third stage — oxytocin (REQ-56)';
COMMENT ON COLUMN public.deliveries.third_stage_cct IS 'Active management of third stage — controlled cord traction (REQ-56)';
COMMENT ON COLUMN public.deliveries.third_stage_uterine_massage IS 'Active management of third stage — uterine massage (REQ-56)';
COMMENT ON COLUMN public.deliveries.mother_post_bp_systolic IS 'Maternal post-birth BP systolic (REQ-56)';
COMMENT ON COLUMN public.deliveries.mother_post_bp_diastolic IS 'Maternal post-birth BP diastolic (REQ-56)';
COMMENT ON COLUMN public.deliveries.mother_post_pulse IS 'Maternal post-birth pulse (REQ-56)';
COMMENT ON COLUMN public.deliveries.mother_post_temp_c IS 'Maternal post-birth temperature °C (REQ-56)';
