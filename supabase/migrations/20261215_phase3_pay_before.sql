-- Phase 3 / REQ-14: pay-before support columns for pharmacy (mirrors lab_orders).
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor if not already present.

ALTER TABLE public.prescriptions
  ADD COLUMN IF NOT EXISTS invoice_line_ids uuid[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.prescriptions.invoice_line_ids IS
  'Billing invoice_lines created at prescribe time for pay-before dispense (REQ-14)';
