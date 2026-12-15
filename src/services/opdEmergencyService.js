/**
 * REQ-4 — OPD emergency route to ICU & Ambulance (reuse existing tables).
 */
import { supabase } from '../config/supabase.js';
import { createEncounter } from './encounterService.js';
import { writeAuditLog } from './auditService.js';

async function loadVisit(visitId) {
  const { data, error } = await supabase.from('opd_visits').select('*').eq('id', visitId).single();
  if (error || !data) {
    const err = new Error('OPD visit not found');
    err.status = 404;
    throw err;
  }
  return data;
}

async function safeCreateEncounter(args) {
  try {
    return await createEncounter(args);
  } catch {
    return null;
  }
}

/** REQ-130: map free-text / explicit value → driver-visible condition category. */
export function normalizeConditionCategory(raw) {
  const key = String(raw || '')
    .toLowerCase()
    .trim();
  if (!key) return 'other';
  if (['trauma', 'obstetric', 'medical', 'pediatric', 'other'].includes(key)) return key;
  if (/traum|injur|fractur|wound|bleed|accident|rta|mvc/.test(key)) return 'trauma';
  if (/pregnan|obstet|labour|labor|deliver|pp?h|eclampsia|gyna?e/.test(key)) return 'obstetric';
  if (/paed|pediatr|infant|neonat|child|baby/.test(key)) return 'pediatric';
  if (/chest|cardiac|stroke|seiz|feve|breath|asthma|diabet|medical|pain/.test(key)) return 'medical';
  return 'other';
}

/**
 * Request ICU transfer from an OPD encounter.
 */
export async function requestIcuFromOpd(visitId, body = {}, actor = {}, req = null) {
  const visit = await loadVisit(visitId);
  const patientId = visit.patient_id;
  const notes = String(body.request_notes || body.notes || '').trim();
  if (!notes) {
    const err = new Error('request_notes is required for ICU transfer');
    err.status = 400;
    throw err;
  }
  const priority = ['low', 'medium', 'high', 'critical'].includes(body.priority_level)
    ? body.priority_level
    : visit.is_urgent
      ? 'critical'
      : 'high';

  const doctorId = visit.doctor_id || actor.id;
  if (!doctorId) {
    const err = new Error('Assign a doctor on the visit (or sign in as Doctor) before ICU request');
    err.status = 400;
    throw err;
  }

  const { data, error } = await supabase
    .from('icu_admission_requests')
    .insert({
      patient_id: patientId,
      doctor_id: doctorId,
      request_status: 'pending',
      priority_level: priority,
      request_notes: `OPD visit ${visitId}: ${notes}`,
      updated_at: new Date().toISOString(),
    })
    .select('*')
    .single();
  if (error) throw error;

  await safeCreateEncounter({
    patientId,
    module: 'icu',
    staffId: actor.id || doctorId,
    status: 'waiting',
    metadata: { kind: 'opd_emergency_icu', priority, opd_visit_id: visitId },
    sourceTable: 'icu_admission_requests',
    sourceId: data.id,
  });

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'icu_admission_request',
    resourceId: data.id,
    patientId,
    module: 'opd',
    after: data,
    metadata: { source: 'opd_emergency', opd_visit_id: visitId },
    req,
  });

  return {
    ...data,
    confirmation: `ICU transfer requested · ${data.request_status}`,
    opd_visit_id: visitId,
  };
}

/**
 * Request ambulance from an OPD encounter.
 */
export async function requestAmbulanceFromOpd(visitId, body = {}, actor = {}, req = null) {
  const visit = await loadVisit(visitId);
  const patientId = visit.patient_id;
  const fromAddress = String(body.from_address || '').trim();
  const toAddress = String(body.to_address || '').trim();
  if (!fromAddress || !toAddress) {
    const err = new Error('from_address and to_address are required');
    err.status = 400;
    throw err;
  }

  const { count: freeCount } = await supabase
    .from('ambulances')
    .select('id', { count: 'exact', head: true })
    .in('status', ['Available', 'available']);
  const noneFree = !freeCount;

  const pr = ['High', 'Medium', 'Low'].includes(body.priority)
    ? body.priority
    : visit.is_urgent
      ? 'High'
      : 'High';

  const conditionCategory = normalizeConditionCategory(
    body.condition_category || body.patient_condition || visit.chief_complaint
  );

  const insertPayload = {
    patient_id: patientId,
    from_address: fromAddress,
    to_address: toAddress,
    priority: pr,
    status: 'pending',
    notes: `OPD visit ${visitId} by ${actor.role || 'staff'} ${actor.id || ''}`,
    pickup_landmark: body.pickup_landmark ? String(body.pickup_landmark).trim() : null,
    contact_phone: body.contact_phone ? String(body.contact_phone).trim() : null,
    patient_condition: body.patient_condition
      ? String(body.patient_condition).trim()
      : visit.chief_complaint || null,
    condition_category: conditionCategory,
  };

  let { data, error } = await supabase.from('ambulance_requests').insert(insertPayload).select('*').single();
  if (
    error &&
    /pickup_landmark|contact_phone|patient_condition|condition_category|column .* does not exist/i.test(
      error.message || ''
    )
  ) {
    delete insertPayload.pickup_landmark;
    delete insertPayload.contact_phone;
    delete insertPayload.patient_condition;
    delete insertPayload.condition_category;
    ({ data, error } = await supabase.from('ambulance_requests').insert(insertPayload).select('*').single());
  }
  if (error && /notes/i.test(error.message || '')) {
    delete insertPayload.notes;
    ({ data, error } = await supabase.from('ambulance_requests').insert(insertPayload).select('*').single());
  }
  if (error) throw error;

  await safeCreateEncounter({
    patientId,
    module: 'ambulance',
    staffId: actor.id || null,
    status: 'waiting',
    metadata: { kind: 'opd_emergency_ambulance', priority: pr, opd_visit_id: visitId },
    sourceTable: 'ambulance_requests',
    sourceId: data.id,
  });

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'ambulance_request',
    resourceId: data.id,
    patientId,
    module: 'opd',
    after: data,
    metadata: { source: 'opd_emergency', opd_visit_id: visitId },
    req,
  });

  return {
    ...data,
    none_free: noneFree,
    none_free_message: noneFree ? 'No ambulance is free right now' : null,
    confirmation: `Ambulance requested · ${data.status}${noneFree ? ' (none free)' : ''}`,
    opd_visit_id: visitId,
  };
}

/** Latest ICU + ambulance status for the visit's patient. */
export async function getOpdEmergencyStatus(visitId) {
  const visit = await loadVisit(visitId);
  const patientId = visit.patient_id;

  const [{ data: icuRows }, { data: ambRows }] = await Promise.all([
    supabase
      .from('icu_admission_requests')
      .select('id, request_status, priority_level, request_notes, created_at, reviewed_at, assigned_bed_id')
      .eq('patient_id', patientId)
      .order('created_at', { ascending: false })
      .limit(5),
    supabase
      .from('ambulance_requests')
      .select(
        'id, status, priority, from_address, to_address, requested_at, pickup_landmark, contact_phone, patient_condition'
      )
      .eq('patient_id', patientId)
      .order('requested_at', { ascending: false })
      .limit(5),
  ]);

  return {
    patient_id: patientId,
    opd_visit_id: visitId,
    icu: (icuRows || [])[0] || null,
    ambulance: (ambRows || [])[0] || null,
    icu_recent: icuRows || [],
    ambulance_recent: ambRows || [],
  };
}
