-- Phase 4 REQ-3: critical lab communication trail + in-app staff notifications.
-- Date: 2026-12-15
-- Apply in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS public.lab_critical_communications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  result_id uuid NOT NULL REFERENCES public.lab_results(id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.lab_orders(id) ON DELETE SET NULL,
  item_id uuid REFERENCES public.lab_order_items(id) ON DELETE SET NULL,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notified_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  notified_name text NOT NULL,
  notified_at timestamptz NOT NULL DEFAULT now(),
  channel text NOT NULL
    CHECK (channel IN ('phone', 'in_person', 'in_app', 'other')),
  read_back_confirmed boolean NOT NULL DEFAULT false,
  read_back_at timestamptz,
  notes text,
  recorded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lab_critical_comms_result_idx
  ON public.lab_critical_communications (result_id, created_at DESC);

CREATE INDEX IF NOT EXISTS lab_critical_comms_order_idx
  ON public.lab_critical_communications (order_id);

COMMENT ON TABLE public.lab_critical_communications IS
  'REQ-3 immutable critical-result notification trail (who/when/channel/read-back)';

ALTER TABLE public.lab_critical_communications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lab_critical_communications FROM anon, authenticated;
GRANT ALL ON TABLE public.lab_critical_communications TO service_role;

-- Append-only: no UPDATE/DELETE policies for clients (service_role bypasses RLS).

CREATE TABLE IF NOT EXISTS public.staff_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  type text NOT NULL,
  title text NOT NULL,
  body text,
  resource_type text,
  resource_id uuid,
  patient_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_notifications_user_idx
  ON public.staff_notifications (user_id, created_at DESC)
  WHERE read_at IS NULL;

COMMENT ON TABLE public.staff_notifications IS
  'REQ-3 in-app notifications (lab verify/send and related)';

ALTER TABLE public.staff_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.staff_notifications FROM anon, authenticated;
GRANT ALL ON TABLE public.staff_notifications TO service_role;
