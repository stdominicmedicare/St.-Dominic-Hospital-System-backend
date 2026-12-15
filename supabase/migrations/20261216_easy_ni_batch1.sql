-- Easy NI Batch 1 — REQ-12 / 37 / 39 / 42 / 43
-- REQ-42: lab_results.entered_by already exists (day-one schema).
-- REQ-43: backfill MFA for every HIV-flagged profile (Admin already forced).

UPDATE public.profiles
SET mfa_required = true,
    updated_at = timezone('utc', now())
WHERE can_access_hiv IS TRUE
  AND COALESCE(mfa_required, false) = false;

COMMENT ON COLUMN public.profiles.mfa_required IS
  '2-step required for Administrator and every can_access_hiv user (REQ-43). Soft/hard via ENABLE_MFA_ENFORCEMENT.';
