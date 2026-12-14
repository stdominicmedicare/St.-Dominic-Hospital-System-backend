-- Phase 2 remediations: defaulter call outcomes; ANC active excludes maternity referral.
-- Date: 2026-12-15

-- REQ-21: call-outcome capture on appointment defaulter list
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS call_outcome text,
  ADD COLUMN IF NOT EXISTS call_outcome_at timestamptz,
  ADD COLUMN IF NOT EXISTS call_outcome_notes text;

COMMENT ON COLUMN public.appointments.call_outcome IS
  'Tracing call outcome for missed/defaulter appointments (e.g. reached, no_answer, rescheduled, refused)';
COMMENT ON COLUMN public.appointments.call_outcome_at IS 'When the tracing call outcome was recorded';
COMMENT ON COLUMN public.appointments.call_outcome_notes IS 'Optional notes for the tracing call';

-- REQ-21: call-outcome on ANC defaulter (missed next ANC visit) list
ALTER TABLE public.anc_pregnancies
  ADD COLUMN IF NOT EXISTS defaulter_call_outcome text,
  ADD COLUMN IF NOT EXISTS defaulter_call_outcome_at timestamptz,
  ADD COLUMN IF NOT EXISTS defaulter_call_notes text;

COMMENT ON COLUMN public.anc_pregnancies.defaulter_call_outcome IS
  'Tracing call outcome for missed ANC next-visit defaulters';
COMMENT ON COLUMN public.anc_pregnancies.defaulter_call_outcome_at IS 'When ANC defaulter call outcome was recorded';
COMMENT ON COLUMN public.anc_pregnancies.defaulter_call_notes IS 'Optional notes for ANC defaulter tracing call';

-- REQ-23: KPI active ANC should exclude pregnancies already referred/admitted to maternity
CREATE OR REPLACE VIEW public.hms_phase3_mch_counts AS
SELECT
  (SELECT count(*)::int FROM public.anc_pregnancies
     WHERE status = 'active' AND referred_to_maternity_at IS NULL) AS anc_active,
  (SELECT count(*)::int FROM public.anc_visits
     WHERE visit_date = (timezone('utc', now())::date)) AS anc_visits_today,
  (SELECT count(*)::int FROM public.anc_pregnancies
     WHERE status = 'active' AND referred_to_maternity_at IS NULL AND high_risk = true) AS anc_high_risk,
  (SELECT count(*)::int FROM public.anc_pregnancies
     WHERE status = 'active'
       AND referred_to_maternity_at IS NULL
       AND edd IS NOT NULL
       AND edd <= (timezone('utc', now())::date + 14)
       AND edd >= (timezone('utc', now())::date)) AS anc_due_2w,
  (SELECT count(*)::int FROM public.maternity_admissions WHERE status = 'in_labour') AS maternity_in_labour,
  (SELECT count(*)::int FROM public.deliveries
     WHERE delivered_at::date = (timezone('utc', now())::date)) AS deliveries_today,
  (SELECT count(*)::int FROM public.deliveries
     WHERE date_trunc('month', delivered_at) = date_trunc('month', timezone('utc', now()))) AS deliveries_mtd,
  (SELECT count(DISTINCT mother_id)::int FROM public.pnc_schedules
     WHERE status IN ('booked','arrived') ) AS pnc_mothers_active,
  (SELECT count(*)::int FROM public.pnc_schedules
     WHERE due_date = (timezone('utc', now())::date)
       AND status IN ('booked','arrived')) AS pnc_due_today,
  (SELECT count(*)::int FROM public.pnc_schedules
     WHERE due_date < (timezone('utc', now())::date)
       AND status IN ('booked','arrived','missed')) AS pnc_overdue,
  (SELECT count(DISTINCT patient_id)::int FROM public.immunization_card_doses) AS imm_children,
  (SELECT count(*)::int FROM public.immunization_card_doses
     WHERE due_date BETWEEN (timezone('utc', now())::date)
                        AND (timezone('utc', now())::date + 7)
       AND status IN ('upcoming','due')) AS imm_due_week,
  (SELECT count(*)::int FROM public.immunization_card_doses
     WHERE status = 'overdue'
        OR (due_date < (timezone('utc', now())::date) AND status IN ('upcoming','due'))) AS imm_overdue,
  (SELECT count(*)::int FROM public.immunization_records
     WHERE given_at = (timezone('utc', now())::date)) AS imm_given_today,
  (SELECT count(*)::int FROM public.fp_encounters
     WHERE provided_at = (timezone('utc', now())::date)) AS fp_clients_today,
  (SELECT count(*)::int FROM public.fp_encounters
     WHERE client_type = 'new'
       AND date_trunc('month', provided_at::timestamptz) = date_trunc('month', timezone('utc', now()))) AS fp_new_mtd,
  (SELECT count(*)::int FROM public.fp_encounters
     WHERE client_type = 'continuing'
       AND date_trunc('month', provided_at::timestamptz) = date_trunc('month', timezone('utc', now()))) AS fp_continuing_mtd,
  (SELECT count(*)::int FROM public.fp_encounters
     WHERE next_visit IS NOT NULL
       AND next_visit < (timezone('utc', now())::date)
       AND status IN ('method_given','continuing','resupply_due')) AS fp_resupply_overdue;

REVOKE ALL ON TABLE public.hms_phase3_mch_counts FROM anon, authenticated;
GRANT SELECT ON TABLE public.hms_phase3_mch_counts TO service_role;
