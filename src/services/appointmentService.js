/**
 * Shared appointment booking for OPD + ANC/PNC/Immunization/FP/HIV.
 * Other modules should call bookAppointment() rather than inserting directly.
 */
import { supabase } from '../config/supabase.js';
import { createEncounter, updateEncounterStatus } from './encounterService.js';
import { writeAuditLog } from './auditService.js';
import { appointmentReminderBody, sendSms, smsConfig } from './smsService.js';
import { normalizeCallOutcome } from './defaulterRules.js';
import { gaWeeksFromLmp } from './mchRules.js';

export const CLINICS = ['opd', 'anc', 'pnc', 'immunization', 'fp', 'hiv', 'pharmacy', 'lab'];
export const HMS_STATUSES = ['booked', 'reminded', 'arrived', 'seen', 'missed'];

const LEGACY_STATUS = {
  booked: 'pending',
  reminded: 'confirmed',
  arrived: 'confirmed',
  seen: 'completed',
  missed: 'cancelled',
};

function actorMeta(actor = {}) {
  return {
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
  };
}

/**
 * Prevent double-book: same doctor_id + slot_start with active hms_status.
 */
export async function assertSlotFree({ doctorId, slotStart, excludeId = null }) {
  if (!doctorId || !slotStart) return;
  let q = supabase
    .from('appointments')
    .select('id, patient_id, hms_status')
    .eq('doctor_id', doctorId)
    .eq('slot_start', slotStart)
    .in('hms_status', ['booked', 'reminded', 'arrived'])
    .limit(1);
  if (excludeId) q = q.neq('id', excludeId);
  const { data, error } = await q;
  if (error) throw error;
  if (data?.length) {
    const err = new Error('That provider slot is already booked');
    err.code = 'DOUBLE_BOOK';
    err.conflict = data[0];
    throw err;
  }
}

/**
 * @param {object} input
 */
/**
 * REQ-25: block premature immunization clinic bookings vs schedule age_days.
 * Parses vaccine from reason like "Penta2" / "Penta dose 2" / "OPV 2", or explicit fields.
 */
async function assertImmunizationAgeAppropriate({
  patientId,
  reason = null,
  vaccineCode = null,
  doseNo = null,
  allowEarly = false,
}) {
  let code = vaccineCode ? String(vaccineCode).trim() : null;
  let dose = doseNo != null ? Number(doseNo) : null;

  if ((!code || !dose) && reason) {
    const r = String(reason);
    const doseMatch = r.match(/dose\s*(\d+)/i) || r.match(/(?:^|[^\d])(\d+)\s*$/);
    if (dose == null && doseMatch) dose = Number(doseMatch[1]);
    const codeMatch = r.match(/\b(BCG|OPV|Penta|PCV|IPV|MR|YF|VitA|Td|HPV|Rota|HepB|Measles)\b/i);
    if (!code && codeMatch) code = codeMatch[1];
    // Compact forms e.g. Penta2 / OPV2
    const compact = r.match(/\b(BCG|OPV|Penta|PCV|IPV|MR|YF|Td|HPV|Rota|HepB)[_\s-]?(\d+)\b/i);
    if (compact) {
      code = code || compact[1];
      dose = dose || Number(compact[2]);
    }
  }

  if (!code) return { checked: false };

  const { data: patient } = await supabase
    .from('profiles')
    .select('id, date_of_birth, full_name')
    .eq('id', patientId)
    .maybeSingle();
  if (!patient?.date_of_birth) return { checked: false, reason: 'no_dob' };

  let scheduleQ = supabase
    .from('immunization_schedule')
    .select('id, vaccine_code, vaccine_name, dose_no, age_days')
    .ilike('vaccine_code', code);
  if (dose != null && Number.isFinite(dose)) scheduleQ = scheduleQ.eq('dose_no', dose);
  const { data: schedules } = await scheduleQ.order('dose_no', { ascending: true }).limit(1);
  const schedule = schedules?.[0];
  if (!schedule) return { checked: false, reason: 'no_schedule' };

  const dob = new Date(`${String(patient.date_of_birth).slice(0, 10)}T00:00:00.000Z`);
  const today = new Date();
  const ageDays = Math.floor((Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - dob.getTime()) / 86400000);
  const dueDays = Number(schedule.age_days) || 0;

  if (ageDays + 1 < dueDays) {
    const msg = `${schedule.vaccine_code} dose ${schedule.dose_no} is due at ${dueDays} days of age; patient is ${ageDays} days old`;
    if (!allowEarly) {
      const err = new Error(msg);
      err.code = 'IMM_TOO_EARLY';
      err.meta = { ageDays, dueDays, vaccine_code: schedule.vaccine_code, dose_no: schedule.dose_no };
      throw err;
    }
    return { checked: true, warned: true, message: msg, ageDays, dueDays, schedule };
  }
  return { checked: true, warned: false, ageDays, dueDays, schedule };
}

export async function bookAppointment({
  patientId,
  clinic = 'opd',
  doctorId = null,
  scheduledAt,
  slotStart = null,
  slotEnd = null,
  reason = null,
  reminderPhone = null,
  reminderSms = false,
  notes = null,
  sourceModule = null,
  actor = {},
  req = null,
  vaccineCode = null,
  doseNo = null,
  allowEarly = false,
}) {
  if (!patientId) throw new Error('patientId is required');
  if (!CLINICS.includes(clinic)) throw new Error(`Invalid clinic: ${clinic}`);
  const when = slotStart || scheduledAt;
  if (!when) throw new Error('scheduledAt / slotStart is required');

  let immunizationGuard = null;
  if (clinic === 'immunization') {
    immunizationGuard = await assertImmunizationAgeAppropriate({
      patientId,
      reason,
      vaccineCode,
      doseNo,
      allowEarly,
    });
  }

  const slot = new Date(when).toISOString();
  await assertSlotFree({ doctorId, slotStart: slot });

  const payload = {
    patient_id: patientId,
    doctor_id: doctorId || null,
    scheduled_at: slot,
    slot_start: slot,
    slot_end: slotEnd ? new Date(slotEnd).toISOString() : null,
    clinic,
    hms_status: 'booked',
    status: LEGACY_STATUS.booked,
    reason: reason || null,
    notes: notes || null,
    reminder_phone: reminderPhone || null,
    reminder_sms: Boolean(reminderSms),
    source_module: sourceModule || clinic,
    created_by: actor.id || null,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase.from('appointments').insert(payload).select('*').single();
  if (error) {
    if (error.code === '23505') {
      const err = new Error('That provider slot is already booked');
      err.code = 'DOUBLE_BOOK';
      throw err;
    }
    throw error;
  }

  let encounter = null;
  try {
    encounter = await createEncounter({
      patientId,
      module: 'appointments',
      staffId: actor.id || null,
      dateTime: slot,
      status: 'waiting',
      metadata: { clinic, appointment_id: data.id, reason },
      sourceTable: 'appointments',
      sourceId: data.id,
    });
    await supabase
      .from('appointments')
      .update({ encounter_id: encounter.id })
      .eq('id', data.id);
    data.encounter_id = encounter.id;
  } catch (e) {
    console.warn('[appointments] encounter write skipped:', e.message);
  }

  await writeAuditLog({
    ...actorMeta(actor),
    action: 'create',
    resourceType: 'appointment',
    resourceId: data.id,
    patientId,
    module: 'appointments',
    after: data,
    metadata: immunizationGuard?.warned ? { immunization_early_override: true, ...immunizationGuard } : undefined,
    req,
  });

  if (immunizationGuard?.warned) {
    data.immunization_warning = immunizationGuard.message;
  }
  return data;
}

export async function updateAppointmentStatus({
  id,
  hmsStatus,
  actor = {},
  req = null,
  patch = {},
}) {
  if (!HMS_STATUSES.includes(hmsStatus)) {
    throw new Error(`Invalid hms_status: ${hmsStatus}`);
  }
  const { data: before, error: bErr } = await supabase
    .from('appointments')
    .select('*')
    .eq('id', id)
    .single();
  if (bErr || !before) throw new Error('Appointment not found');

  const now = new Date().toISOString();
  const updates = {
    hms_status: hmsStatus,
    status: LEGACY_STATUS[hmsStatus],
    updated_at: now,
    ...patch,
  };
  if (hmsStatus === 'reminded') updates.reminded_at = now;
  if (hmsStatus === 'arrived') updates.arrived_at = now;
  if (hmsStatus === 'seen') updates.seen_at = now;
  if (hmsStatus === 'missed') updates.missed_at = now;

  const { data, error } = await supabase
    .from('appointments')
    .update(updates)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;

  if (before.encounter_id) {
    const encStatus =
      hmsStatus === 'seen' ? 'done' : hmsStatus === 'missed' ? 'no_show' : hmsStatus === 'arrived' ? 'in_progress' : 'waiting';
    try {
      await updateEncounterStatus(before.encounter_id, encStatus, { hms_status: hmsStatus });
    } catch {
      /* ignore */
    }
  }

  await writeAuditLog({
    ...actorMeta(actor),
    action: 'edit',
    resourceType: 'appointment',
    resourceId: id,
    patientId: data.patient_id,
    module: 'appointments',
    before,
    after: data,
    req,
  });

  return data;
}

export async function rescheduleAppointment({
  id,
  scheduledAt,
  slotStart = null,
  doctorId = undefined,
  actor = {},
  req = null,
}) {
  const { data: before } = await supabase.from('appointments').select('*').eq('id', id).single();
  if (!before) throw new Error('Appointment not found');
  if (['seen', 'missed'].includes(before.hms_status)) {
    throw new Error('Cannot reschedule a seen or missed appointment');
  }

  const slot = new Date(slotStart || scheduledAt).toISOString();
  const provider = doctorId !== undefined ? doctorId : before.doctor_id;
  await assertSlotFree({ doctorId: provider, slotStart: slot, excludeId: id });

  const { data, error } = await supabase
    .from('appointments')
    .update({
      scheduled_at: slot,
      slot_start: slot,
      doctor_id: provider,
      hms_status: 'booked',
      status: LEGACY_STATUS.booked,
      reminded_at: null,
      arrived_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select('*')
    .single();
  if (error) {
    if (error.code === '23505') {
      const err = new Error('That provider slot is already booked');
      err.code = 'DOUBLE_BOOK';
      throw err;
    }
    throw error;
  }

  await writeAuditLog({
    ...actorMeta(actor),
    action: 'edit',
    resourceType: 'appointment',
    resourceId: id,
    patientId: data.patient_id,
    module: 'appointments',
    before,
    after: data,
    metadata: { reschedule: true },
    req,
  });

  return data;
}

export async function listAppointments({
  date = null,
  from = null,
  to = null,
  clinic = null,
  hmsStatus = null,
  patientId = null,
  defaulters = false,
  limit = 200,
} = {}) {
  let q = supabase
    .from('appointments')
    .select(
      '*, patient:profiles!appointments_patient_id_fkey(id, full_name, mrn, phone, sex, date_of_birth), provider:profiles!appointments_doctor_id_fkey(id, full_name, role)'
    )
    .order('slot_start', { ascending: true })
    .limit(Math.min(limit, 500));

  if (patientId) q = q.eq('patient_id', patientId);
  if (clinic) q = q.eq('clinic', clinic);
  if (hmsStatus) q = q.eq('hms_status', hmsStatus);
  if (defaulters) {
    q = q.eq('hms_status', 'missed');
  } else if (date) {
    const dayStart = `${date}T00:00:00.000Z`;
    const dayEnd = `${date}T23:59:59.999Z`;
    q = q.gte('scheduled_at', dayStart).lte('scheduled_at', dayEnd);
  } else {
    if (from) q = q.gte('scheduled_at', from);
    if (to) q = q.lte('scheduled_at', to);
  }

  const { data, error } = await q;
  let rows;
  if (error) {
    // Fallback without joins if FK names differ
    let q2 = supabase.from('appointments').select('*').order('scheduled_at', { ascending: true }).limit(limit);
    if (patientId) q2 = q2.eq('patient_id', patientId);
    if (clinic) q2 = q2.eq('clinic', clinic);
    if (hmsStatus) q2 = q2.eq('hms_status', hmsStatus);
    if (defaulters) q2 = q2.eq('hms_status', 'missed');
    else if (date) {
      q2 = q2.gte('scheduled_at', `${date}T00:00:00.000Z`).lte('scheduled_at', `${date}T23:59:59.999Z`);
    }
    const fallback = await q2;
    if (fallback.error) throw fallback.error;
    rows = fallback.data || [];
  } else {
    rows = data || [];
  }

  // REQ-24: enrich ANC appointments with live GA from pregnancy LMP (prefer active)
  const ancPatientIds = [
    ...new Set(rows.filter((r) => r.clinic === 'anc' && r.patient_id).map((r) => r.patient_id)),
  ];
  let pregByPatient = {};
  if (ancPatientIds.length) {
    const { data: pregs } = await supabase
      .from('anc_pregnancies')
      .select('id, patient_id, lmp, edd, status, created_at')
      .in('patient_id', ancPatientIds)
      .not('lmp', 'is', null)
      .order('created_at', { ascending: false });
    for (const p of pregs || []) {
      const cur = pregByPatient[p.patient_id];
      if (!cur) {
        pregByPatient[p.patient_id] = p;
        continue;
      }
      // Prefer active over delivered/closed
      if (cur.status !== 'active' && p.status === 'active') pregByPatient[p.patient_id] = p;
    }
  }

  return rows.map((r) => {
    let enriched = r;
    if (r.clinic === 'anc' && pregByPatient[r.patient_id]) {
      const preg = pregByPatient[r.patient_id];
      const onDate = r.scheduled_at || r.slot_start || new Date();
      const ga = gaWeeksFromLmp(preg.lmp, onDate);
      // Only show live GA when clinically plausible (0–42 weeks)
      const showGa = ga != null && ga >= 0 && ga <= 42;
      enriched = {
        ...r,
        ga_weeks: showGa ? ga : null,
        edd: showGa ? preg.edd || null : preg.edd || null,
        pregnancy_id: preg.id,
        ga_label: showGa ? `${ga} weeks GA (live)` : null,
      };
    }
    if (defaulters || r.hms_status === 'missed') {
      return { ...enriched, list_label: 'Missed / defaulters', defaulter_kind: 'appointment_missed' };
    }
    return enriched;
  });
}

/** REQ-21: record tracing call outcome on a missed appointment. */
export async function recordAppointmentCallOutcome({
  id,
  callOutcome,
  notes = null,
  actor = {},
  req = null,
} = {}) {
  const outcome = normalizeCallOutcome(callOutcome);
  if (!outcome) throw new Error('call_outcome is required');
  const { data: before, error: bErr } = await supabase.from('appointments').select('*').eq('id', id).single();
  if (bErr || !before) throw new Error('Appointment not found');
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('appointments')
    .update({
      call_outcome: outcome,
      call_outcome_at: now,
      call_outcome_notes: notes || null,
      updated_at: now,
    })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    ...actorMeta(actor),
    action: 'edit',
    resourceType: 'appointment',
    resourceId: id,
    patientId: data.patient_id,
    module: 'appointments',
    before,
    after: data,
    metadata: { call_outcome: outcome },
    req,
  });
  return data;
}

/**
 * Send day-before (or date=) SMS reminders for appointments with reminder_sms.
 * HTML 2.2 — does not send on book; bulk / cron only.
 */
export async function sendAppointmentReminders({
  date = null,
  actor = {},
  req = null,
} = {}) {
  const cfg = smsConfig();
  const target =
    date ||
    (() => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString().slice(0, 10);
    })();

  const rows = await listAppointments({ date: target, limit: 500 });
  const candidates = (rows || []).filter(
    (r) =>
      r.reminder_sms &&
      ['booked', 'reminded'].includes(r.hms_status || r.status) &&
      (r.reminder_phone || r.patient?.phone)
  );

  const results = {
    date: target,
    provider: cfg.provider,
    sms_enabled: cfg.enabled,
    sent: 0,
    skipped: 0,
    failed: 0,
    items: [],
  };

  for (const row of candidates) {
    const phone = row.reminder_phone || row.patient?.phone;
    // Prefer sms_consent when we can load it; if join lacks it, allow send when reminder_sms set.
    let consentOk = true;
    if (row.patient_id) {
      const { data: pat } = await supabase
        .from('profiles')
        .select('id, sms_consent, full_name, phone')
        .eq('id', row.patient_id)
        .maybeSingle();
      if (pat && pat.sms_consent === false) {
        consentOk = false;
      }
      if (!row.patient && pat) {
        row.patient = pat;
      }
    }
    if (!consentOk) {
      results.skipped += 1;
      results.items.push({ id: row.id, status: 'skipped', reason: 'sms_consent=false' });
      continue;
    }

    const body = appointmentReminderBody({
      clinic: row.clinic,
      scheduledAt: row.scheduled_at || row.slot_start,
      patientName: row.patient?.full_name,
    });
    const send = await sendSms({
      to: phone,
      body,
      meta: { appointment_id: row.id, reference: String(row.id).replace(/-/g, '').slice(0, 32) },
    });

    if (!send.ok) {
      if (send.skipped) {
        results.skipped += 1;
        results.items.push({ id: row.id, status: 'skipped', reason: send.error });
      } else {
        results.failed += 1;
        results.items.push({ id: row.id, status: 'failed', reason: send.error });
      }
      continue;
    }

    if (row.hms_status !== 'reminded') {
      await updateAppointmentStatus({
        id: row.id,
        hmsStatus: 'reminded',
        actor,
        req,
      });
    } else {
      await supabase
        .from('appointments')
        .update({ reminded_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', row.id);
    }

    results.sent += 1;
    results.items.push({
      id: row.id,
      status: 'sent',
      mocked: Boolean(send.mocked),
      providerMessageId: send.providerMessageId,
      to: send.to,
      // REQ-38 evidence: include body preview (neutral clinic wording)
      body,
    });
  }

  await writeAuditLog({
    ...actorMeta(actor),
    action: 'export',
    resourceType: 'appointment_sms_reminders',
    module: 'appointments',
    metadata: {
      date: target,
      sent: results.sent,
      skipped: results.skipped,
      failed: results.failed,
      provider: cfg.provider,
    },
    req,
  }).catch(() => {});

  return results;
}

/**
 * Mark booked/reminded appointments whose day has ended as missed.
 * Called manually (no cron yet) via POST /api/hms/appointments/mark-missed.
 */
export async function markMissedEndOfDay({ asOfDate = null, actor = {}, req = null } = {}) {
  const day = asOfDate || new Date().toISOString().slice(0, 10);
  const end = `${day}T23:59:59.999Z`;
  const { data: rows, error } = await supabase
    .from('appointments')
    .select('id')
    .lte('scheduled_at', end)
    .in('hms_status', ['booked', 'reminded'])
    .limit(500);
  if (error) throw error;

  const updated = [];
  for (const row of rows || []) {
    const appt = await updateAppointmentStatus({
      id: row.id,
      hmsStatus: 'missed',
      actor,
      req,
    });
    updated.push(appt);
  }
  return { date: day, marked: updated.length, appointments: updated };
}
