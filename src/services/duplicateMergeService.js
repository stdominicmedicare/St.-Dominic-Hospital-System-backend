/**
 * REQ-49 — assign duplicate patient clusters to a records officer with due date.
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';

function fingerprintFor(ids = []) {
  return [...ids].filter(Boolean).sort().join('|');
}

export async function listRecordsOfficers() {
  // app_role enum may not include Administrator / RecordsOfficer in all envs
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, email, role')
    .in('role', ['Admin', 'Receptionist', 'RecordsOfficer'])
    .eq('is_active', true)
    .order('full_name');
  if (error && /invalid input value for enum|RecordsOfficer/i.test(error.message || '')) {
    const { data: fallback, error: err2 } = await supabase
      .from('profiles')
      .select('id, full_name, email, role')
      .in('role', ['Admin', 'Receptionist'])
      .eq('is_active', true)
      .order('full_name');
    if (err2) throw err2;
    return fallback || [];
  }
  if (error) throw error;
  return data || [];
}

export async function listMergeCases({ assignedTo = null, mineOnly = false, userId = null, status = 'open' } = {}) {
  let q = supabase
    .from('duplicate_merge_cases')
    .select(
      '*, assignee:profiles!duplicate_merge_cases_assigned_to_fkey(id, full_name, email, role)'
    )
    .order('due_date', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: false });
  if (status) q = q.eq('status', status);
  if (mineOnly && userId) q = q.eq('assigned_to', userId);
  else if (assignedTo) q = q.eq('assigned_to', assignedTo);

  let { data, error } = await q;
  if (error && /duplicate_merge_cases|schema cache|does not exist/i.test(error.message || '')) {
    return [];
  }
  if (error && /assignee|profiles!/i.test(error.message || '')) {
    let q2 = supabase.from('duplicate_merge_cases').select('*').order('due_date', { ascending: true });
    if (status) q2 = q2.eq('status', status);
    if (mineOnly && userId) q2 = q2.eq('assigned_to', userId);
    else if (assignedTo) q2 = q2.eq('assigned_to', assignedTo);
    ({ data, error } = await q2);
    if (error && /duplicate_merge_cases|does not exist/i.test(error.message || '')) return [];
    if (error) throw error;
  }
  if (error) throw error;
  return data || [];
}

export async function createMergeCase(body = {}, actor = {}, req = null) {
  const duplicateIds = Array.isArray(body.duplicate_candidate_ids)
    ? body.duplicate_candidate_ids.filter(Boolean)
    : body.duplicate_id
      ? [body.duplicate_id]
      : [];
  const survivorId = body.survivor_candidate_id || body.survivor_id || duplicateIds[0] || null;
  if (!survivorId || duplicateIds.length < 1) {
    throw Object.assign(new Error('survivor_candidate_id and duplicate_candidate_ids required'), {
      status: 400,
    });
  }
  if (!body.assigned_to) {
    throw Object.assign(new Error('assigned_to (records officer) is required'), { status: 400 });
  }
  if (!body.due_date) {
    throw Object.assign(new Error('due_date is required'), { status: 400 });
  }

  const allIds = [...new Set([survivorId, ...duplicateIds])];
  const row = {
    fingerprint: fingerprintFor(allIds),
    survivor_candidate_id: survivorId,
    duplicate_candidate_ids: duplicateIds,
    match_summary: body.match_summary || body.duplicates || [],
    assigned_to: body.assigned_to,
    due_date: body.due_date,
    status: 'open',
    notes: body.notes || null,
    created_by: actor.id || null,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase.from('duplicate_merge_cases').insert(row).select('*').single();
  if (error) {
    if (/duplicate_merge_cases|does not exist/i.test(error.message || '')) {
      throw Object.assign(new Error('Apply migration 20261216_easy_partial.sql for merge assignments'), {
        status: 503,
      });
    }
    throw error;
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'duplicate_merge_case',
    resourceId: data.id,
    module: 'patients',
    after: data,
    req,
  });
  return data;
}

export async function updateMergeCase(id, body = {}, actor = {}, req = null) {
  const patch = { updated_at: new Date().toISOString() };
  if (body.assigned_to !== undefined) patch.assigned_to = body.assigned_to;
  if (body.due_date !== undefined) patch.due_date = body.due_date;
  if (body.status !== undefined) patch.status = body.status;
  if (body.notes !== undefined) patch.notes = body.notes;
  if (body.survivor_candidate_id !== undefined) patch.survivor_candidate_id = body.survivor_candidate_id;
  if (body.duplicate_candidate_ids !== undefined) {
    patch.duplicate_candidate_ids = body.duplicate_candidate_ids;
    patch.fingerprint = fingerprintFor([
      body.survivor_candidate_id,
      ...(body.duplicate_candidate_ids || []),
    ]);
  }

  const { data, error } = await supabase
    .from('duplicate_merge_cases')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'duplicate_merge_case',
    resourceId: id,
    module: 'patients',
    after: data,
    req,
  });
  return data;
}

/** Mark open cases involving these patients as merged after a successful merge. */
export async function markCasesMergedForPatients(survivorId, duplicateId, actor = {}, req = null) {
  if (!survivorId || !duplicateId) return;
  const { data: open } = await supabase
    .from('duplicate_merge_cases')
    .select('id, survivor_candidate_id, duplicate_candidate_ids')
    .eq('status', 'open');
  for (const c of open || []) {
    const ids = new Set([c.survivor_candidate_id, ...(c.duplicate_candidate_ids || [])].filter(Boolean));
    if (ids.has(survivorId) && ids.has(duplicateId)) {
      await updateMergeCase(c.id, { status: 'merged' }, actor, req);
    }
  }
}
