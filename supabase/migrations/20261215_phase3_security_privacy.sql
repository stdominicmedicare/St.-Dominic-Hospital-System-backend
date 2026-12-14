-- Phase 3: REQ-94 job titles, REQ-148 security alerts, REQ-173 volunteer tasks, REQ-197 DP/SAR.
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor.

-- REQ-94: job title aligned to operational role
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS job_title text;

COMMENT ON COLUMN public.profiles.job_title IS
  'Display job title that must align with operational role (REQ-94)';

-- REQ-197: named data-protection lead (profile id) + org settings blob
CREATE TABLE IF NOT EXISTS public.data_protection_settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  dp_lead_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  dp_lead_name text,
  dp_lead_email text,
  retention_json jsonb NOT NULL DEFAULT '{
    "clinical_records_years": 7,
    "billing_years": 7,
    "audit_logs_years": 7,
    "appointments_years": 3,
    "backups_days": 30
  }'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.data_protection_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.data_protection_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.data_protection_settings FROM anon, authenticated;
GRANT ALL ON TABLE public.data_protection_settings TO service_role;

-- REQ-197: patient subject-access / data requests log
CREATE TABLE IF NOT EXISTS public.data_subject_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  requester_name text,
  requester_email text,
  request_type text NOT NULL DEFAULT 'access'
    CHECK (request_type IN ('access', 'rectification', 'erasure', 'portability', 'other')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'completed', 'rejected')),
  received_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL DEFAULT (timezone('utc', now()) + interval '30 days'),
  completed_at timestamptz,
  notes text,
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS data_subject_requests_status_idx
  ON public.data_subject_requests (status, due_at);

ALTER TABLE public.data_subject_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.data_subject_requests FROM anon, authenticated;
GRANT ALL ON TABLE public.data_subject_requests TO service_role;

-- REQ-148: security alert queue (owner + status)
CREATE TABLE IF NOT EXISTS public.security_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_type text NOT NULL,
  title text NOT NULL,
  detail text,
  source_table text,
  source_id text,
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged', 'resolved')),
  owner_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  owner_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS security_alerts_source_uidx
  ON public.security_alerts (alert_type, source_table, source_id)
  WHERE status IN ('open', 'acknowledged');

CREATE INDEX IF NOT EXISTS security_alerts_status_idx
  ON public.security_alerts (status, created_at DESC);

ALTER TABLE public.security_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.security_alerts FROM anon, authenticated;
GRANT ALL ON TABLE public.security_alerts TO service_role;

-- REQ-173: minimized volunteer follow-up tasks (no diagnosis / no HIV clinic)
CREATE TABLE IF NOT EXISTS public.volunteer_followup_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid REFERENCES public.appointments(id) ON DELETE CASCADE,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  patient_name text NOT NULL,
  phone text,
  landmark text,
  reason text NOT NULL DEFAULT 'missed visit',
  clinic text,
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
  assigned_volunteer_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS volunteer_followup_tasks_status_idx
  ON public.volunteer_followup_tasks (status, created_at DESC);

ALTER TABLE public.volunteer_followup_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.volunteer_followup_tasks FROM anon, authenticated;
GRANT ALL ON TABLE public.volunteer_followup_tasks TO service_role;

COMMENT ON TABLE public.volunteer_followup_tasks IS
  'REQ-173: volunteers see only name, phone, landmark, reason — never diagnosis/results; HIV tracing excluded';
