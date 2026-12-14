/**
 * REQ-197 — Retention per record type, SAR request log, named DP lead.
 */
import { supabase } from '../config/supabase.js';

const DEFAULT_RETENTION = {
  clinical_records_years: 7,
  billing_years: 7,
  audit_logs_years: 7,
  appointments_years: 3,
  backups_days: 30,
};

export async function getDataProtectionSettings() {
  const { data, error } = await supabase.from('data_protection_settings').select('*').eq('id', 1).maybeSingle();
  if (error) {
    if (/relation|does not exist/i.test(error.message)) {
      return {
        migration_required: true,
        retention_json: DEFAULT_RETENTION,
        dp_lead_name: null,
        dp_lead_email: null,
        dp_lead_user_id: null,
      };
    }
    throw error;
  }
  return {
    migration_required: false,
    ...(data || { id: 1, retention_json: DEFAULT_RETENTION }),
  };
}

export async function updateDataProtectionSettings(payload = {}, actor = {}) {
  const patch = {
    updated_at: new Date().toISOString(),
  };
  if (payload.retention_json) patch.retention_json = payload.retention_json;
  if (payload.dp_lead_user_id !== undefined) patch.dp_lead_user_id = payload.dp_lead_user_id || null;
  if (payload.dp_lead_name !== undefined) patch.dp_lead_name = payload.dp_lead_name || null;
  if (payload.dp_lead_email !== undefined) patch.dp_lead_email = payload.dp_lead_email || null;

  if (payload.dp_lead_user_id) {
    const { data: lead } = await supabase
      .from('profiles')
      .select('id, full_name, email')
      .eq('id', payload.dp_lead_user_id)
      .maybeSingle();
    if (lead) {
      patch.dp_lead_name = lead.full_name || patch.dp_lead_name;
      patch.dp_lead_email = lead.email || patch.dp_lead_email;
    }
  }

  const { data, error } = await supabase
    .from('data_protection_settings')
    .upsert({ id: 1, ...patch })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

export async function listSubjectRequests({ status = null, limit = 100 } = {}) {
  let q = supabase
    .from('data_subject_requests')
    .select('*')
    .order('due_at', { ascending: true })
    .limit(limit);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) {
    if (/relation|does not exist/i.test(error.message)) {
      return { requests: [], migration_required: true };
    }
    throw error;
  }
  return { requests: data || [], migration_required: false };
}

export async function createSubjectRequest(body = {}, actor = {}) {
  const dueDays = Number(body.due_days) || 30;
  const due_at =
    body.due_at ||
    new Date(Date.now() + dueDays * 86400000).toISOString();
  const row = {
    patient_id: body.patient_id || null,
    requester_name: body.requester_name || null,
    requester_email: body.requester_email || null,
    request_type: body.request_type || 'access',
    status: 'open',
    due_at,
    notes: body.notes || null,
    assigned_to: body.assigned_to || null,
    created_by: actor.id || null,
  };
  const { data, error } = await supabase.from('data_subject_requests').insert(row).select('*').single();
  if (error) throw error;
  return data;
}

export async function updateSubjectRequest(id, body = {}) {
  const patch = { updated_at: new Date().toISOString() };
  for (const k of ['status', 'notes', 'assigned_to', 'due_at', 'requester_name', 'requester_email']) {
    if (body[k] !== undefined) patch[k] = body[k];
  }
  if (body.status === 'completed') patch.completed_at = new Date().toISOString();
  const { data, error } = await supabase
    .from('data_subject_requests')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}
