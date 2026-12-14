/**
 * REQ-2 — Clinical doctor referrals (ANC/PNC → OPD inbox + outcome loop).
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';

const OPEN_STATUSES = ['pending', 'accepted', 'in_review'];
const URGENCY_RANK = { emergency: 3, urgent: 2, routine: 1 };

const PATIENT_FIELDS = 'id, full_name, mrn, phone, sex, date_of_birth';

function statusLabel(status) {
  if (status === 'pending') return 'Referred / pending review';
  if (status === 'accepted') return 'Referral accepted';
  if (status === 'in_review') return 'Referral in review';
  if (status === 'completed') return 'Referral completed';
  if (status === 'cancelled') return 'Referral cancelled';
  return status;
}

function sortInbox(rows) {
  return [...rows].sort((a, b) => {
    const ua = URGENCY_RANK[a.urgency] || 0;
    const ub = URGENCY_RANK[b.urgency] || 0;
    if (ua !== ub) return ub - ua;
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  });
}

async function attachPeople(rows) {
  const list = rows || [];
  if (!list.length) return [];
  const patientIds = [...new Set(list.map((r) => r.patient_id).filter(Boolean))];
  const staffIds = [
    ...new Set(
      list
        .flatMap((r) => [r.sender_id, r.assigned_to, r.reviewed_by])
        .filter(Boolean)
    ),
  ];
  const idSet = [...new Set([...patientIds, ...staffIds])];
  const map = {};
  if (idSet.length) {
    const { data } = await supabase.from('profiles').select(PATIENT_FIELDS).in('id', idSet);
    (data || []).forEach((p) => {
      map[p.id] = p;
    });
  }
  return list.map((r) => ({
    ...r,
    status_label: statusLabel(r.status),
    patient: map[r.patient_id] || null,
    sender: r.sender_id ? map[r.sender_id] || null : null,
    assignee: r.assigned_to ? map[r.assigned_to] || null : null,
  }));
}

/**
 * Create a priority doctor referral.
 */
export async function createReferral(body = {}, actor = {}, req = null) {
  const patientId = body.patient_id;
  const reason = String(body.reason || '').trim();
  const sourceModule = String(body.source_module || '').trim().toLowerCase();
  if (!patientId) {
    const err = new Error('patient_id is required');
    err.status = 400;
    throw err;
  }
  if (!reason) {
    const err = new Error('reason is required');
    err.status = 400;
    throw err;
  }
  if (!['anc', 'pnc', 'maternity', 'opd', 'other'].includes(sourceModule)) {
    const err = new Error('source_module must be anc|pnc|maternity|opd|other');
    err.status = 400;
    throw err;
  }

  const urgency = ['routine', 'urgent', 'emergency'].includes(body.urgency)
    ? body.urgency
    : 'urgent';

  const now = new Date().toISOString();
  const payload = {
    patient_id: patientId,
    sender_id: actor.id || null,
    sender_role: actor.role || null,
    source_module: sourceModule,
    source_record_type: body.source_record_type || null,
    source_record_id: body.source_record_id || null,
    reason,
    urgency,
    status: 'pending',
    created_at: now,
    updated_at: now,
  };

  const { data, error } = await supabase
    .from('clinical_referrals')
    .insert(payload)
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'clinical_referral',
    resourceId: data.id,
    patientId,
    module: sourceModule,
    after: data,
    metadata: { urgency, reason },
    req,
  });

  const [enriched] = await attachPeople([data]);
  return enriched;
}

/** OPD / doctor referral inbox (open + recently completed). */
export async function listReferralInbox({ status = null, limit = 100 } = {}) {
  let q = supabase
    .from('clinical_referrals')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(Math.min(Number(limit) || 100, 200));

  if (status) {
    q = q.eq('status', status);
  } else {
    q = q.in('status', [...OPEN_STATUSES, 'completed']);
  }

  const { data, error } = await q;
  if (error) throw error;
  const enriched = await attachPeople(data || []);
  return sortInbox(enriched);
}

/** List referrals for a patient or source record (ANC/PNC outcome view). */
export async function listReferrals({
  patientId = null,
  sourceModule = null,
  sourceRecordId = null,
  status = null,
  openOnly = false,
  limit = 50,
} = {}) {
  let q = supabase
    .from('clinical_referrals')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(Math.min(Number(limit) || 50, 200));

  if (patientId) q = q.eq('patient_id', patientId);
  if (sourceModule) q = q.eq('source_module', sourceModule);
  if (sourceRecordId) q = q.eq('source_record_id', sourceRecordId);
  if (status) q = q.eq('status', status);
  if (openOnly) q = q.in('status', OPEN_STATUSES);

  const { data, error } = await q;
  if (error) throw error;
  return attachPeople(data || []);
}

/**
 * Accept / in_review / complete / cancel with optional outcome.
 * Completing requires outcome text.
 */
export async function updateReferralStatus(id, body = {}, actor = {}, req = null) {
  const next = String(body.status || '').trim();
  if (!['accepted', 'in_review', 'completed', 'cancelled'].includes(next)) {
    const err = new Error('status must be accepted|in_review|completed|cancelled');
    err.status = 400;
    throw err;
  }

  const { data: before, error: findErr } = await supabase
    .from('clinical_referrals')
    .select('*')
    .eq('id', id)
    .single();
  if (findErr || !before) {
    const err = new Error('Referral not found');
    err.status = 404;
    throw err;
  }

  if (before.status === 'completed' || before.status === 'cancelled') {
    const err = new Error(`Referral already ${before.status}`);
    err.status = 409;
    throw err;
  }

  const outcome =
    body.outcome != null ? String(body.outcome).trim() : before.outcome || null;
  if (next === 'completed' && !outcome) {
    const err = new Error('outcome is required to complete a referral');
    err.status = 400;
    throw err;
  }

  const now = new Date().toISOString();
  const updates = {
    status: next,
    outcome,
    updated_at: now,
    reviewed_by: actor.id || before.reviewed_by,
  };

  if (next === 'accepted') {
    updates.accepted_at = before.accepted_at || now;
    updates.assigned_to = body.assigned_to || actor.id || before.assigned_to;
  }
  if (next === 'in_review') {
    updates.assigned_to = body.assigned_to || actor.id || before.assigned_to;
    if (!before.accepted_at) updates.accepted_at = now;
  }
  if (next === 'completed') {
    updates.completed_at = now;
    updates.assigned_to = body.assigned_to || actor.id || before.assigned_to;
  }

  const { data, error } = await supabase
    .from('clinical_referrals')
    .update(updates)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'clinical_referral',
    resourceId: id,
    patientId: before.patient_id,
    module: 'opd',
    before,
    after: data,
    metadata: { from: before.status, to: next },
    req,
  });

  const [enriched] = await attachPeople([data]);
  return enriched;
}

/** Map of patient_id → latest open referral (for queue / ANC chips). */
export async function openReferralsByPatientIds(patientIds = []) {
  const ids = [...new Set((patientIds || []).filter(Boolean))];
  if (!ids.length) return {};
  const { data, error } = await supabase
    .from('clinical_referrals')
    .select('*')
    .in('patient_id', ids)
    .in('status', OPEN_STATUSES)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const map = {};
  for (const row of data || []) {
    if (!map[row.patient_id]) {
      map[row.patient_id] = {
        ...row,
        status_label: statusLabel(row.status),
      };
    }
  }
  return map;
}

export { statusLabel, OPEN_STATUSES };
