/**
 * REQ-45 — General ward / admission board (outside maternity).
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';
import { addChargeLine } from './billingService.js';

async function patientBrief(id) {
  if (!id) return null;
  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, mrn, sex, date_of_birth, phone')
    .eq('id', id)
    .maybeSingle();
  return data;
}

export async function listWardBoard() {
  const { data: beds, error } = await supabase
    .from('ward_beds')
    .select('*')
    .order('ward_code')
    .order('bed_code');
  if (error) {
    if (/ward_beds|schema cache|does not exist/i.test(error.message || '')) return [];
    throw error;
  }

  const { data: open } = await supabase
    .from('ward_admissions')
    .select('*')
    .eq('status', 'admitted');

  const byBed = Object.fromEntries((open || []).filter((a) => a.bed_id).map((a) => [a.bed_id, a]));
  const board = [];
  for (const bed of beds || []) {
    const adm = byBed[bed.id] || null;
    const patient = adm ? await patientBrief(adm.patient_id) : null;
    board.push({ ...bed, admission: adm, patient });
  }
  return board;
}

export async function getWardKpis() {
  const board = await listWardBoard();
  const free = board.filter((b) => b.status === 'free' && !b.admission).length;
  const occupied = board.filter((b) => b.admission || b.status === 'occupied').length;
  return { beds_total: board.length, beds_free: free, occupied, admissions_open: occupied };
}

export async function admitToWard({
  patientId,
  bedId = null,
  wardCode = 'GEN',
  bedCode = null,
  diagnosis = null,
  sourceModule = 'opd',
  sourceId = null,
  actor = {},
  req = null,
}) {
  if (!patientId) throw new Error('patientId required');

  let bed = null;
  if (bedId) {
    const { data } = await supabase.from('ward_beds').select('*').eq('id', bedId).maybeSingle();
    bed = data;
  } else if (bedCode) {
    const { data } = await supabase
      .from('ward_beds')
      .select('*')
      .eq('ward_code', wardCode)
      .eq('bed_code', bedCode)
      .maybeSingle();
    bed = data;
  } else {
    const { data } = await supabase
      .from('ward_beds')
      .select('*')
      .eq('ward_code', wardCode)
      .eq('status', 'free')
      .order('bed_code')
      .limit(1)
      .maybeSingle();
    bed = data;
  }
  if (!bed) throw new Error('No free ward bed available');
  if (bed.status !== 'free') throw new Error('Selected bed is not free');

  const { data: adm, error } = await supabase
    .from('ward_admissions')
    .insert({
      patient_id: patientId,
      bed_id: bed.id,
      ward_code: bed.ward_code,
      bed_code: bed.bed_code,
      admitted_by: actor.id || null,
      diagnosis: diagnosis || null,
      source_module: sourceModule,
      source_id: sourceId ? String(sourceId) : null,
      status: 'admitted',
    })
    .select('*')
    .single();
  if (error) throw error;

  await supabase
    .from('ward_beds')
    .update({ status: 'occupied', updated_at: new Date().toISOString() })
    .eq('id', bed.id);

  try {
    await addChargeLine({
      patientId,
      description: `Ward admission ${bed.ward_name || bed.ward_code} bed ${bed.bed_code}`,
      quantity: 1,
      unitPrice: 200,
      sourceModule: 'wards',
      sourceTable: 'ward_admissions',
      sourceId: adm.id,
      createdBy: actor.id,
      actor,
      req,
    });
  } catch (e) {
    console.warn('[wards] charge skipped:', e.message);
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'ward_admission',
    resourceId: adm.id,
    patientId,
    module: 'wards',
    after: adm,
    req,
  });

  return { ...adm, bed, patient: await patientBrief(patientId) };
}

export async function dischargeFromWard({
  admissionId,
  summary = null,
  actor = {},
  req = null,
}) {
  const { data: before } = await supabase.from('ward_admissions').select('*').eq('id', admissionId).single();
  if (!before) throw new Error('Admission not found');
  if (before.status !== 'admitted') throw new Error('Admission is not open');

  const { data, error } = await supabase
    .from('ward_admissions')
    .update({
      status: 'discharged',
      discharged_at: new Date().toISOString(),
      discharge_summary: summary || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', admissionId)
    .select('*')
    .single();
  if (error) throw error;

  if (before.bed_id) {
    await supabase
      .from('ward_beds')
      .update({ status: 'cleaning', updated_at: new Date().toISOString() })
      .eq('id', before.bed_id);
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'discharge',
    resourceType: 'ward_admission',
    resourceId: admissionId,
    patientId: before.patient_id,
    module: 'wards',
    before,
    after: data,
    req,
  });

  return data;
}

export async function markBedFree(bedId, actor = {}, req = null) {
  const { data, error } = await supabase
    .from('ward_beds')
    .update({ status: 'free', updated_at: new Date().toISOString() })
    .eq('id', bedId)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'ward_bed',
    resourceId: bedId,
    module: 'wards',
    after: data,
    req,
  });
  return data;
}
