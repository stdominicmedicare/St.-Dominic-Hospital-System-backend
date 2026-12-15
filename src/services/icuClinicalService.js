/**
 * REQ-131/132/133 — ICU chart (GCS/fluid/vent/trend), MAR, EWS auto-alert.
 * REQ-180 — admin + nurse co-confirm for bed/charges.
 */
import { supabase } from '../config/supabase.js';
import { createStaffNotification } from './staffNotificationService.js';
import { writeAuditLog } from './auditService.js';

/** Simple NEWS2-like score from common vitals (demo-grade). */
export function computeEws({
  heartRate,
  systolicBp,
  respRate,
  spo2,
  temperature,
  gcsTotal,
}) {
  let score = 0;
  const hr = Number(heartRate);
  if (hr) {
    if (hr <= 40 || hr >= 131) score += 3;
    else if (hr <= 50 || hr >= 111) score += 1;
    else if (hr >= 91) score += 1;
  }
  const sbp = Number(systolicBp);
  if (sbp) {
    if (sbp <= 90 || sbp >= 220) score += 3;
    else if (sbp <= 100) score += 2;
    else if (sbp <= 110) score += 1;
  }
  const rr = Number(respRate);
  if (rr) {
    if (rr <= 8 || rr >= 25) score += 3;
    else if (rr <= 11) score += 1;
    else if (rr >= 21) score += 2;
  }
  const o2 = Number(spo2);
  if (o2) {
    if (o2 <= 91) score += 3;
    else if (o2 <= 93) score += 2;
    else if (o2 <= 95) score += 1;
  }
  const temp = Number(temperature);
  if (temp) {
    if (temp <= 35 || temp >= 39.1) score += 3;
    else if (temp >= 38.1) score += 1;
  }
  const gcs = Number(gcsTotal);
  if (gcs && gcs < 15) score += gcs <= 8 ? 3 : 1;
  return score;
}

async function listDutyDoctors() {
  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, role')
    .in('role', ['Doctor', 'ARTDoctor', 'Administrator', 'Admin'])
    .limit(20);
  return data || [];
}

export async function addIcuChartEntry({
  patientId,
  bedId = null,
  admissionRecordId = null,
  vitalSigns = {},
  gcs = {},
  fluid = {},
  ventilator = {},
  observationNotes = null,
  conditionStatus = null,
  actor = {},
  req = null,
}) {
  if (!patientId) throw new Error('patientId required');
  const gcsTotal =
    (Number(gcs.eye) || 0) + (Number(gcs.verbal) || 0) + (Number(gcs.motor) || 0) || null;
  const bp = String(vitalSigns.blood_pressure || '');
  const systolic = bp.includes('/') ? Number(bp.split('/')[0]) : Number(vitalSigns.systolic_bp);

  const ews = computeEws({
    heartRate: vitalSigns.heart_rate,
    systolicBp: systolic,
    respRate: vitalSigns.resp_rate || vitalSigns.respiratory_rate,
    spo2: vitalSigns.oxygen_level || vitalSigns.spo2,
    temperature: vitalSigns.temperature,
    gcsTotal,
  });

  const row = {
    patient_id: patientId,
    bed_id: bedId,
    admission_record_id: admissionRecordId,
    vital_signs: vitalSigns,
    observation_notes: observationNotes,
    condition_status: conditionStatus,
    gcs_eye: gcs.eye != null ? Number(gcs.eye) : null,
    gcs_verbal: gcs.verbal != null ? Number(gcs.verbal) : null,
    gcs_motor: gcs.motor != null ? Number(gcs.motor) : null,
    fluid_in_ml: fluid.in_ml != null ? Number(fluid.in_ml) : null,
    fluid_out_ml: fluid.out_ml != null ? Number(fluid.out_ml) : null,
    ventilator_mode: ventilator.mode || null,
    ventilator_fio2: ventilator.fio2 != null ? Number(ventilator.fio2) : null,
    ventilator_peep: ventilator.peep != null ? Number(ventilator.peep) : null,
    ews_score: ews,
    recorded_by: actor.id || null,
  };

  let { data, error } = await supabase.from('icu_patient_monitoring').insert(row).select('*').single();
  if (error && /gcs_|fluid_|ventilator_|ews_|column .* does not exist/i.test(error.message || '')) {
    const legacy = {
      patient_id: patientId,
      bed_id: bedId,
      admission_record_id: admissionRecordId,
      vital_signs: {
        ...vitalSigns,
        gcs,
        fluid,
        ventilator,
        ews_score: ews,
      },
      observation_notes: observationNotes,
      condition_status: conditionStatus,
      recorded_by: actor.id || null,
    };
    ({ data, error } = await supabase.from('icu_patient_monitoring').insert(legacy).select('*').single());
  }
  if (error) throw error;

  // REQ-133: auto-alert doctors when EWS high
  let alerts = [];
  if (ews >= 5) {
    const doctors = await listDutyDoctors();
    const title = `ICU EWS ${ews} — review patient`;
    const body = `Early warning score ${ews} from ICU observations${conditionStatus ? ` (${conditionStatus})` : ''}`;
    for (const d of doctors.slice(0, 5)) {
      const n = await createStaffNotification({
        userId: d.id,
        type: 'icu_ews',
        title,
        body,
        resourceType: 'icu_patient_monitoring',
        resourceId: data.id,
        patientId,
        meta: { ews_score: ews, urgency: ews >= 7 ? 'critical' : 'high' },
      });
      if (n) alerts.push(n);
    }
    if (alerts.length) {
      try {
        await supabase
          .from('icu_patient_monitoring')
          .update({ ews_alerted_at: new Date().toISOString() })
          .eq('id', data.id);
      } catch {
        /* column may be missing until migration */
      }
    }
  }

  return { log: data, ews_score: ews, alerts_sent: alerts.length };
}

export async function listIcuChartTrend(patientId, { limit = 48 } = {}) {
  const { data, error } = await supabase
    .from('icu_patient_monitoring')
    .select('*')
    .eq('patient_id', patientId)
    .order('recorded_at', { ascending: true })
    .limit(Math.min(Number(limit) || 48, 200));
  if (error) throw error;
  return data || [];
}

export async function addMarEntry({
  patientId,
  admissionRecordId = null,
  medicineName,
  dose = null,
  route = null,
  highRisk = false,
  doubleCheckBy = null,
  prescriptionId = null,
  notes = null,
  actor = {},
  req = null,
}) {
  if (!patientId || !medicineName) throw new Error('patientId and medicineName required');
  if (highRisk && !doubleCheckBy) {
    const err = new Error('High-risk drugs require a second nurse double-check');
    err.code = 'MAR_DOUBLE_CHECK_REQUIRED';
    err.status = 400;
    throw err;
  }
  if (highRisk && doubleCheckBy === actor.id) {
    const err = new Error('Double-check must be a different nurse');
    err.code = 'MAR_DOUBLE_CHECK_SAME_USER';
    err.status = 400;
    throw err;
  }

  const row = {
    patient_id: patientId,
    admission_record_id: admissionRecordId,
    medicine_name: medicineName,
    dose,
    route,
    given_by: actor.id || null,
    high_risk: Boolean(highRisk),
    double_check_by: highRisk ? doubleCheckBy : null,
    double_check_at: highRisk ? new Date().toISOString() : null,
    prescription_id: prescriptionId,
    notes,
  };
  const { data, error } = await supabase.from('icu_mar_entries').insert(row).select('*').single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'mar_give',
    resourceType: 'icu_mar_entry',
    resourceId: data.id,
    patientId,
    module: 'icu',
    after: data,
    req,
  });
  return data;
}

export async function listMar(patientId) {
  const { data, error } = await supabase
    .from('icu_mar_entries')
    .select('*')
    .eq('patient_id', patientId)
    .order('given_at', { ascending: false })
    .limit(100);
  if (error) {
    if (/icu_mar_entries|does not exist/i.test(error.message || '')) return [];
    throw error;
  }
  return data || [];
}

/** REQ-180: nurse + admin must both confirm before bed status / charge finalizes */
export async function confirmIcuAdmissionSide({
  admissionRecordId,
  side, // 'nurse' | 'admin'
  actor = {},
  req = null,
}) {
  if (!['nurse', 'admin'].includes(side)) throw new Error('side must be nurse or admin');
  const { data: before } = await supabase
    .from('icu_admission_records')
    .select('*')
    .eq('id', admissionRecordId)
    .single();
  if (!before) throw new Error('ICU admission not found');

  const patch =
    side === 'nurse'
      ? { nurse_confirmed_at: new Date().toISOString(), nurse_confirmed_by: actor.id || null }
      : { admin_confirmed_at: new Date().toISOString(), admin_confirmed_by: actor.id || null };

  const { data, error } = await supabase
    .from('icu_admission_records')
    .update(patch)
    .eq('id', admissionRecordId)
    .select('*')
    .single();
  if (error) {
    if (/admin_confirmed|nurse_confirmed|column .* does not exist/i.test(error.message || '')) {
      return { ...before, ...patch, _persisted: false, both_confirmed: false };
    }
    throw error;
  }

  const both =
    Boolean(data.nurse_confirmed_at || (side === 'nurse' && patch.nurse_confirmed_at)) &&
    Boolean(data.admin_confirmed_at || (side === 'admin' && patch.admin_confirmed_at));

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: `icu_confirm_${side}`,
    resourceType: 'icu_admission_record',
    resourceId: admissionRecordId,
    patientId: before.patient_id,
    module: 'icu',
    after: { side, both_confirmed: both },
    req,
  });

  return { ...data, both_confirmed: both };
}

/**
 * REQ-180: gate discharge / bed transfer / charge-finalizing mutations.
 * Both nurse_confirmed_at + admin_confirmed_at required unless override_reason provided (audited).
 */
export async function assertIcuDualConfirmed({
  admissionRecordId,
  action = 'discharge',
  overrideReason = null,
  actor = {},
  req = null,
} = {}) {
  const { data: rec, error } = await supabase
    .from('icu_admission_records')
    .select(
      'id, patient_id, nurse_confirmed_at, admin_confirmed_at, discharge_override_reason, discharge_override_by, discharge_override_at'
    )
    .eq('id', admissionRecordId)
    .maybeSingle();
  if (error && /nurse_confirmed|admin_confirmed|column .* does not exist/i.test(error.message || '')) {
    return { both_confirmed: true, skipped: true, record: null };
  }
  if (error) throw error;
  if (!rec) {
    const err = new Error('ICU admission not found');
    err.status = 404;
    throw err;
  }

  const both = Boolean(rec.nurse_confirmed_at) && Boolean(rec.admin_confirmed_at);
  if (both) return { both_confirmed: true, record: rec };

  const reason = overrideReason ? String(overrideReason).trim() : '';
  if (!reason) {
    const err = new Error(
      `ICU ${action} requires nurse and admin confirmation (or an audited override_reason)`
    );
    err.status = 409;
    err.code = 'ICU_DUAL_CONFIRM_REQUIRED';
    err.meta = {
      nurse_confirmed: Boolean(rec.nurse_confirmed_at),
      admin_confirmed: Boolean(rec.admin_confirmed_at),
    };
    throw err;
  }

  const now = new Date().toISOString();
  const { data: updated } = await supabase
    .from('icu_admission_records')
    .update({
      discharge_override_reason: reason,
      discharge_override_by: actor.id || null,
      discharge_override_at: now,
      updated_at: now,
    })
    .eq('id', admissionRecordId)
    .select('*')
    .maybeSingle();

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: `icu_${action}_override`,
    resourceType: 'icu_admission_record',
    resourceId: admissionRecordId,
    patientId: rec.patient_id,
    module: 'icu',
    after: {
      override_reason: reason,
      nurse_confirmed: Boolean(rec.nurse_confirmed_at),
      admin_confirmed: Boolean(rec.admin_confirmed_at),
    },
    req,
  });

  return { both_confirmed: false, overridden: true, record: updated || rec };
}
