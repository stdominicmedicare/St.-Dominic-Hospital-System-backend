-- Phase 4 REQ-1: ANC high-risk care plan fields (block routine auto-book).
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor.

ALTER TABLE public.anc_visits
  ADD COLUMN IF NOT EXISTS care_plan_actions text,
  ADD COLUMN IF NOT EXISTS care_plan_interval_days int,
  ADD COLUMN IF NOT EXISTS care_plan_recorded_at timestamptz;

COMMENT ON COLUMN public.anc_visits.care_plan_actions IS
  'REQ-1 structured care plan actions required when high-risk before next-visit booking';
COMMENT ON COLUMN public.anc_visits.care_plan_interval_days IS
  'REQ-1 shorter follow-up interval (days), max 14 for high-risk';
COMMENT ON COLUMN public.anc_visits.care_plan_recorded_at IS
  'When care plan was recorded on this visit';
