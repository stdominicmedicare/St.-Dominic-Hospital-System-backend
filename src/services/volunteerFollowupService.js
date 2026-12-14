/**
 * REQ-173 — Volunteer follow-up tasks: name, phone, landmark, reason only.
 * Never diagnosis/results; HIV clinic tracing stays with HIV team (excluded).
 */
import { supabase } from '../config/supabase.js';

function minimizeTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    patient_name: row.patient_name,
    phone: row.phone,
    landmark: row.landmark,
    reason: row.reason || 'missed visit',
    status: row.status,
    created_at: row.created_at,
  };
}

/** Resolve display fields from HMS patients table (not profiles). */
async function loadPatientSlim(patientId) {
  if (!patientId) return {};
  const { data, error } = await supabase
    .from('patients')
    .select('id, full_name, first_name, last_name, phone, address_village')
    .eq('id', patientId)
    .maybeSingle();
  if (error || !data) {
    // HMS patients may also exist as profiles with the same id
    const { data: prof } = await supabase
      .from('profiles')
      .select('id, full_name, first_name, last_name, phone, address_village')
      .eq('id', patientId)
      .maybeSingle();
    if (!prof) return {};
    const full =
      prof.full_name ||
      [prof.first_name, prof.last_name].filter(Boolean).join(' ') ||
      'Patient';
    return {
      full_name: full,
      phone: prof.phone || null,
      landmark: prof.address_village || null,
    };
  }
  const full =
    data.full_name ||
    [data.first_name, data.last_name].filter(Boolean).join(' ') ||
    'Patient';
  return {
    full_name: full,
    phone: data.phone || null,
    landmark: data.address_village || null,
  };
}

/** Pull open missed non-HIV appointments into minimized volunteer tasks. */
export async function syncMissedVisitTasks() {
  const { data: missed, error } = await supabase
    .from('appointments')
    .select('id, clinic, hms_status, patient_id, reminder_phone, reason')
    .eq('hms_status', 'missed')
    .neq('clinic', 'hiv')
    .order('scheduled_at', { ascending: false })
    .limit(100);

  if (error) throw error;

  const created = [];
  for (const a of missed || []) {
    if (String(a.clinic || '').toLowerCase() === 'hiv') continue;
    const { data: existing } = await supabase
      .from('volunteer_followup_tasks')
      .select('id')
      .eq('appointment_id', a.id)
      .in('status', ['open', 'in_progress'])
      .maybeSingle();
    if (existing) continue;

    const patient = await loadPatientSlim(a.patient_id);
    if (a.patient_id) {
      const { data: prof } = await supabase
        .from('profiles')
        .select('volunteer_contact_consent')
        .eq('id', a.patient_id)
        .maybeSingle();
      const c = prof?.volunteer_contact_consent;
      if (c === 'none') continue;
    }
    // patient_id column FKs profiles — leave null for HMS patients; name/phone/landmark only
    const row = {
      appointment_id: a.id,
      patient_id: null,
      patient_name: patient.full_name || 'Patient',
      phone: a.reminder_phone || patient.phone || null,
      landmark: patient.landmark || null,
      reason: 'missed visit',
      clinic: a.clinic || null,
      status: 'open',
    };
    const { data, error: insErr } = await supabase
      .from('volunteer_followup_tasks')
      .insert(row)
      .select('*')
      .single();
    if (insErr) {
      if (/relation|does not exist/i.test(insErr.message)) {
        return { created: [], migration_required: true };
      }
      // Retry without optional columns if schema drift
      if (/landmark|column/i.test(insErr.message)) {
        const { landmark: _l, ...slim } = row;
        const retry = await supabase.from('volunteer_followup_tasks').insert(slim).select('*').single();
        if (!retry.error && retry.data) created.push(retry.data);
        continue;
      }
      continue;
    }
    if (data) created.push(data);
  }
  return { created, migration_required: false };
}

export async function listVolunteerFollowupTasks({ status = 'open', limit = 50 } = {}) {
  await syncMissedVisitTasks().catch(() => ({ created: [] }));

  let q = supabase
    .from('volunteer_followup_tasks')
    .select('id, patient_name, phone, landmark, reason, status, created_at, clinic')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (status) q = q.eq('status', status);

  const { data, error } = await q;
  if (error) {
    if (/relation|does not exist/i.test(error.message)) {
      return { tasks: [], migration_required: true };
    }
    throw error;
  }

  // Hard exclude any HIV-related rows that slipped in
  const tasks = (data || [])
    .filter((t) => String(t.clinic || '').toLowerCase() !== 'hiv')
    .map((t) => minimizeTask(t));

  return { tasks, migration_required: false };
}

export async function updateVolunteerFollowupTask(id, { status }) {
  if (!['open', 'in_progress', 'done', 'cancelled'].includes(status)) {
    throw new Error('Invalid status');
  }
  const { data, error } = await supabase
    .from('volunteer_followup_tasks')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('id, patient_name, phone, landmark, reason, status, created_at')
    .single();
  if (error) throw error;
  return minimizeTask(data);
}
