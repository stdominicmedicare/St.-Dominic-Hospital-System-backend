-- Phase 5 Batches C–F: inbox, portal, blood, privacy, handoffs, modules (REQ-47,50,76,97–102,106,107,117,145,147,151,156,157,172,176,181,184,186,198,199)
-- Date: 2026-12-15

-- REQ-98 / REQ-97 / REQ-151 — doctor unified urgency inbox
CREATE TABLE IF NOT EXISTS public.doctor_inbox_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignee_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'lab_result',
  urgency text NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'urgent', 'emergency', 'critical')),
  title text NOT NULL,
  body text,
  resource_type text,
  resource_id text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'escalated', 'closed')),
  acknowledged_at timestamptz,
  acknowledged_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  escalated_at timestamptz,
  follow_up_action text,
  escalate_due_at timestamptz,
  handed_from_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS doctor_inbox_assignee_idx
  ON public.doctor_inbox_items (assignee_user_id, status, urgency, created_at DESC);

CREATE TABLE IF NOT EXISTS public.doctor_duty_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  on_duty boolean NOT NULL DEFAULT true,
  duty_doctor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  clocked_in_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  clocked_out_at timestamptz,
  handoff_note text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS doctor_duty_active_idx ON public.doctor_duty_sessions (doctor_user_id, clocked_out_at);

-- REQ-107 / REQ-97 — patient lab release holds
CREATE TABLE IF NOT EXISTS public.patient_lab_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  lab_order_id uuid NOT NULL,
  lab_item_id uuid,
  test_code text,
  test_name text,
  result_value text,
  is_critical boolean NOT NULL DEFAULT false,
  hold_reason text,
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'visible')),
  clinician_released_at timestamptz,
  clinician_released_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  patient_visible_at timestamptz,
  sms_link_token text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS patient_lab_releases_patient_idx
  ON public.patient_lab_releases (patient_id, status, created_at DESC);

-- REQ-50 — correction / void notifications after release
CREATE TABLE IF NOT EXISTS public.clinical_correction_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  module text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  original_value jsonb,
  new_value jsonb,
  change_reason text NOT NULL,
  changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notify_doctor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  doctor_notified_at timestamptz,
  patient_notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

-- REQ-47 — maternal death review
CREATE TABLE IF NOT EXISTS public.maternal_death_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  outcome text NOT NULL,
  notification_sent_at timestamptz,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'in_review', 'completed')),
  assigned_reviewer_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  findings text,
  completed_at timestamptz,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

-- REQ-99 — blood request clinical context
ALTER TABLE public.blood_requests
  ADD COLUMN IF NOT EXISTS requesting_department text,
  ADD COLUMN IF NOT EXISTS sample_status text CHECK (sample_status IS NULL OR sample_status IN ('not_sent', 'sent', 'received', 'matched')),
  ADD COLUMN IF NOT EXISTS ready_at timestamptz,
  ADD COLUMN IF NOT EXISTS ready_ack_note text;

-- REQ-100–102, 117 — patient portal account on profiles (Patient role)
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS portal_activation_code text,
  ADD COLUMN IF NOT EXISTS portal_activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS portal_pin_hash text,
  ADD COLUMN IF NOT EXISTS portal_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS portal_hide_hiv boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS portal_hide_fp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS volunteer_contact_consent text CHECK (
    volunteer_contact_consent IS NULL OR volunteer_contact_consent IN ('none', 'phone', 'visit', 'both')
  );

CREATE TABLE IF NOT EXISTS public.patient_otp_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  otp_code text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'ussd', 'sms_link')),
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE TABLE IF NOT EXISTS public.patient_portal_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  device_fingerprint text NOT NULL,
  user_agent text,
  first_seen_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  last_seen_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  alert_sent_at timestamptz,
  UNIQUE (patient_id, device_fingerprint)
);

-- REQ-106 — adolescent privacy on parent-linked accounts
CREATE TABLE IF NOT EXISTS public.portal_family_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  child_patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  hide_sensitive boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (parent_patient_id, child_patient_id)
);

-- REQ-145 — HIV linkage-to-care queue
CREATE TABLE IF NOT EXISTS public.hiv_linkage_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  source_module text NOT NULL,
  source_id text,
  test_result text NOT NULL DEFAULT 'positive',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'enrolled', 'lost')),
  enrolled_art_id uuid,
  opened_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  closed_at timestamptz,
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text
);

CREATE INDEX IF NOT EXISTS hiv_linkage_open_idx ON public.hiv_linkage_queue (status, opened_at DESC);

-- REQ-147 — access lifecycle queue (HR joiners/leavers + HIV flag requests)
CREATE TABLE IF NOT EXISTS public.access_lifecycle_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  request_type text NOT NULL CHECK (request_type IN ('joiner', 'leaver', 'hiv_access', 'other')),
  full_name text,
  last_working_day date,
  requested_flag text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'auto_revoked')),
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  resolved_at timestamptz
);

-- REQ-76 — downtime back-entry
CREATE TABLE IF NOT EXISTS public.downtime_back_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  module text NOT NULL,
  event_occurred_at timestamptz NOT NULL,
  entered_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  entered_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  summary text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending_sync' CHECK (status IN ('pending_sync', 'synced', 'rejected')),
  synced_resource_type text,
  synced_resource_id text
);

-- REQ-181 — Sent & received handoffs
CREATE TABLE IF NOT EXISTS public.handoff_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  sender_portal text NOT NULL,
  receiver_portal text NOT NULL,
  receiver_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  subject text NOT NULL,
  body text,
  urgency text NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'urgent')),
  status text NOT NULL DEFAULT 'sent' CHECK (
    status IN ('sent', 'received', 'accepted', 'returned', 'done', 'cancelled')
  ),
  overdue_at timestamptz,
  received_at timestamptz,
  completed_at timestamptz,
  return_reason text,
  reminder_sent_at timestamptz,
  resource_type text,
  resource_id text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS handoff_receiver_idx ON public.handoff_messages (receiver_portal, status, created_at DESC);
CREATE INDEX IF NOT EXISTS handoff_sender_idx ON public.handoff_messages (sender_user_id, status, created_at DESC);

-- REQ-156/157 — patient booking payment simulation
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS patient_request_type text CHECK (
    patient_request_type IS NULL OR patient_request_type IN ('book', 'cancel', 'reschedule')
  ),
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'none'
    CHECK (payment_status IN ('none', 'pending', 'paid', 'refunded', 'waived')),
  ADD COLUMN IF NOT EXISTS payment_method text,
  ADD COLUMN IF NOT EXISTS payment_reference text,
  ADD COLUMN IF NOT EXISTS booking_receipt_id uuid,
  ADD COLUMN IF NOT EXISTS reschedule_of_id uuid REFERENCES public.appointments(id) ON DELETE SET NULL;

-- REQ-176 — specialist clinics
CREATE TABLE IF NOT EXISTS public.specialist_clinics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  specialty text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  timetable_json jsonb NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS public.specialist_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL REFERENCES public.specialist_clinics(id) ON DELETE CASCADE,
  session_date date NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  doctor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in_progress', 'closed')),
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

CREATE TABLE IF NOT EXISTS public.specialist_consultations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.specialist_sessions(id) ON DELETE CASCADE,
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  referral_id uuid,
  chief_complaint text,
  assessment text,
  plan text,
  orders_json jsonb NOT NULL DEFAULT '[]',
  follow_up_at timestamptz,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

INSERT INTO public.specialist_clinics (code, name, specialty, timetable_json)
SELECT v.code, v.name, v.specialty, '[]'::jsonb
FROM (VALUES
  ('MED', 'Internal medicine', 'medicine'),
  ('SUR', 'General surgery', 'surgery'),
  ('PAED', 'Paediatrics', 'paediatrics'),
  ('EYE', 'Eye clinic', 'eye'),
  ('ENT', 'ENT', 'ent'),
  ('DENT', 'Dental', 'dental'),
  ('ORTH', 'Orthopaedics', 'orthopaedics'),
  ('MH', 'Mental health', 'mental_health'),
  ('CARD', 'Cardiology', 'cardiology')
) AS v(code, name, specialty)
WHERE NOT EXISTS (SELECT 1 FROM public.specialist_clinics LIMIT 1);

-- REQ-184 — emergency department
CREATE TABLE IF NOT EXISTS public.emergency_encounters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  unknown_patient_label text,
  triage_category text NOT NULL CHECK (triage_category IN ('immediate', 'very_urgent', 'urgent', 'standard', 'non_urgent')),
  triage_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  resuscitation_notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'to_icu', 'to_ward', 'discharged')),
  from_ambulance_id uuid,
  icu_handoff_at timestamptz,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

-- REQ-186 — theatre
CREATE TABLE IF NOT EXISTS public.theatre_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  case_date date NOT NULL DEFAULT (timezone('utc', now()))::date,
  procedure_name text NOT NULL,
  surgeon_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'listed' CHECK (status IN ('listed', 'sign_in', 'time_out', 'sign_out', 'recovery', 'done')),
  who_sign_in_at timestamptz,
  who_time_out_at timestamptz,
  who_sign_out_at timestamptz,
  anaesthesia_notes text,
  operation_notes text,
  recovery_observations text,
  swab_count_in int,
  swab_count_out int,
  instrument_count_ok boolean,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

-- REQ-199 — volunteer visit tracking
ALTER TABLE public.volunteer_followup_tasks
  ADD COLUMN IF NOT EXISTS visit_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS visit_ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS visit_latitude numeric,
  ADD COLUMN IF NOT EXISTS visit_longitude numeric,
  ADD COLUMN IF NOT EXISTS pair_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pair_volunteer_name text,
  ADD COLUMN IF NOT EXISTS overdue_alert_at timestamptz;

REVOKE ALL ON TABLE public.doctor_inbox_items FROM anon, authenticated;
REVOKE ALL ON TABLE public.doctor_duty_sessions FROM anon, authenticated;
REVOKE ALL ON TABLE public.patient_lab_releases FROM anon, authenticated;
REVOKE ALL ON TABLE public.clinical_correction_notices FROM anon, authenticated;
REVOKE ALL ON TABLE public.maternal_death_reviews FROM anon, authenticated;
REVOKE ALL ON TABLE public.patient_otp_sessions FROM anon, authenticated;
REVOKE ALL ON TABLE public.patient_portal_devices FROM anon, authenticated;
REVOKE ALL ON TABLE public.portal_family_links FROM anon, authenticated;
REVOKE ALL ON TABLE public.hiv_linkage_queue FROM anon, authenticated;
REVOKE ALL ON TABLE public.access_lifecycle_queue FROM anon, authenticated;
REVOKE ALL ON TABLE public.downtime_back_entries FROM anon, authenticated;
REVOKE ALL ON TABLE public.handoff_messages FROM anon, authenticated;
REVOKE ALL ON TABLE public.specialist_clinics FROM anon, authenticated;
REVOKE ALL ON TABLE public.specialist_sessions FROM anon, authenticated;
REVOKE ALL ON TABLE public.specialist_consultations FROM anon, authenticated;
REVOKE ALL ON TABLE public.emergency_encounters FROM anon, authenticated;
REVOKE ALL ON TABLE public.theatre_cases FROM anon, authenticated;

GRANT ALL ON TABLE public.doctor_inbox_items TO service_role;
GRANT ALL ON TABLE public.doctor_duty_sessions TO service_role;
GRANT ALL ON TABLE public.patient_lab_releases TO service_role;
GRANT ALL ON TABLE public.clinical_correction_notices TO service_role;
GRANT ALL ON TABLE public.maternal_death_reviews TO service_role;
GRANT ALL ON TABLE public.patient_otp_sessions TO service_role;
GRANT ALL ON TABLE public.patient_portal_devices TO service_role;
GRANT ALL ON TABLE public.portal_family_links TO service_role;
GRANT ALL ON TABLE public.hiv_linkage_queue TO service_role;
GRANT ALL ON TABLE public.access_lifecycle_queue TO service_role;
GRANT ALL ON TABLE public.downtime_back_entries TO service_role;
GRANT ALL ON TABLE public.handoff_messages TO service_role;
GRANT ALL ON TABLE public.specialist_clinics TO service_role;
GRANT ALL ON TABLE public.specialist_sessions TO service_role;
GRANT ALL ON TABLE public.specialist_consultations TO service_role;
GRANT ALL ON TABLE public.emergency_encounters TO service_role;
GRANT ALL ON TABLE public.theatre_cases TO service_role;