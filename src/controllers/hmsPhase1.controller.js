/**
 * Phase 1 HMS: Patients (13), OPD (01), Appointments (02), Home counts.
 */
import { supabase } from '../config/supabase.js';
import { normalizeFlags } from '../permissions/hmsRoles.js';
import {
  listPatientsForHms,
  registerHmsPatient,
  updateHmsPatient,
  deactivatePatient,
  findDuplicatePatients,
  getHmsTimeline,
  patientListKpis,
  searchIcd10,
  listLinkedFamily,
  PATIENT_SELECT,
  PATIENT_SELECT_LEGACY,
  buildFullName,
} from '../services/patientHmsService.js';
import { getExistingModuleCounts } from '../services/existingModulesService.js';
import {
  listOpdQueue,
  checkInPatient,
  updateOpdVisit,
  bookFollowUpFromOpd,
  getOpdKpis,
} from '../services/opdService.js';
import { openReferralsByPatientIds } from '../services/referralService.js';
import {
  requestIcuFromOpd,
  requestAmbulanceFromOpd,
  getOpdEmergencyStatus,
} from '../services/opdEmergencyService.js';
import {
  bookAppointment,
  updateAppointmentStatus,
  rescheduleAppointment,
  listAppointments,
  markMissedEndOfDay,
  sendAppointmentReminders,
  CLINICS,
} from '../services/appointmentService.js';
import { getPendingCounts } from '../services/billingService.js';
import { getMchHomeCounts } from '../services/mchService.js';
import { mergePatients } from './records.controller.js';
import { buildExcelBuffer, buildPdfBuffer, sendBinary } from '../services/exportService.js';
import { writeAuditLog } from '../services/auditService.js';
import { OPD_STEPS, opdStatusToStep } from '../services/vitalsService.js';
import { canAccessHiv, maskHivAppointmentRow } from '../utils/hivPrivacy.js';

function actorFrom(req) {
  return {
    id: req.user?.id,
    email: req.user?.email || req.profile?.email,
    role: req.role,
  };
}

function ageFromDob(dob) {
  if (!dob) return null;
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age;
}

// ---------- Home ----------
export async function homeCounts(req, res) {
  try {
    const p2 = await getPendingCounts().catch(() => ({}));
    let row = {};
    const viewRes = await supabase.from('hms_phase1_counts').select('*').maybeSingle();
    if (!viewRes.error && viewRes.data) row = viewRes.data;
    // Fallback KPIs if Phase 1 view not applied yet
    if (viewRes.error || row.opd_visits_today == null) {
      const today = new Date().toISOString().slice(0, 10);
      const [opd, appt, missed, patients] = await Promise.all([
        supabase
          .from('opd_visits')
          .select('id', { count: 'exact', head: true })
          .eq('visit_date', today)
          .neq('status', 'cancelled'),
        supabase
          .from('appointments')
          .select('id', { count: 'exact', head: true })
          .gte('scheduled_at', `${today}T00:00:00.000Z`)
          .lte('scheduled_at', `${today}T23:59:59.999Z`),
        supabase
          .from('appointments')
          .select('id', { count: 'exact', head: true })
          .eq('hms_status', 'missed')
          .gte('scheduled_at', `${today}T00:00:00.000Z`)
          .lte('scheduled_at', `${today}T23:59:59.999Z`),
        supabase
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'Patient')
          .is('merged_into_id', null)
          .eq('is_active', true),
      ]);
      row = {
        opd_visits_today: opd.count || 0,
        appointments_today: appt.count || 0,
        appointments_missed_today: missed.count || 0,
        total_patients: patients.count || 0,
        patients_registered_today: 0,
        opd_waiting_triage: 0,
      };
    }
    const mch = await getMchHomeCounts().catch(() => ({}));
    res.json({
      ...row,
      ...p2,
      ...mch,
      opd_visits_today: row.opd_visits_today ?? 0,
      appointments_today: row.appointments_today ?? 0,
      appointments_missed_today: row.appointments_missed_today ?? 0,
      total_patients: row.total_patients ?? 0,
      patients_registered_today: row.patients_registered_today ?? 0,
      anc_visits_today: mch.anc_visits_today ?? 0,
      maternity_in_labour: mch.maternity_in_labour ?? 0,
      deliveries_mtd: mch.deliveries_mtd ?? 0,
      pnc_due_today: mch.pnc_due_today ?? 0,
      imm_due_week: mch.imm_due_week ?? 0,
      fp_clients_today: mch.fp_clients_today ?? 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ---------- Patients ----------
export async function patientsList(req, res) {
  try {
    const rows = await listPatientsForHms({
      q: req.query.q || '',
      limit: Number(req.query.limit) || 50,
      includeInactive: req.query.inactive === '1',
      actorRole: req.role,
      actorFlags: normalizeFlags(req.profile || req.flags || {}),
    });
    const enriched = rows.map((p) => ({
      ...p,
      age: ageFromDob(p.date_of_birth),
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function patientsKpis(req, res) {
  try {
    const kpis = await patientListKpis();
    res.json(kpis);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function patientsCheckDuplicates(req, res) {
  try {
    const body = req.body || {};
    const full_name = buildFullName(body);
    const duplicates = await findDuplicatePatients({
      full_name,
      phone: body.phone,
      date_of_birth: body.date_of_birth,
      email: body.email,
      exclude_id: body.exclude_id,
    });
    res.json({ duplicates, count: duplicates.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientsRegister(req, res) {
  try {
    const patient = await registerHmsPatient(req.body || {}, actorFrom(req), req);
    res.status(201).json(patient);
  } catch (err) {
    if (err.code === 'DUPLICATE_PATIENT') {
      return res.status(409).json({
        error: err.message,
        code: 'DUPLICATE_PATIENT',
        duplicates: err.duplicates || [],
      });
    }
    res.status(400).json({ error: err.message });
  }
}

export async function patientsGet(req, res) {
  try {
    let { data, error } = await supabase
      .from('profiles')
      .select(PATIENT_SELECT)
      .eq('id', req.params.id)
      .eq('role', 'Patient')
      .single();
    if (error && /known_as|name_history|column .* does not exist/i.test(error.message || '')) {
      ({ data, error } = await supabase
        .from('profiles')
        .select(PATIENT_SELECT_LEGACY)
        .eq('id', req.params.id)
        .eq('role', 'Patient')
        .single());
    }
    if (error || !data) return res.status(404).json({ error: 'Patient not found' });
    await writeAuditLog({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      actorRole: req.role,
      action: 'view',
      resourceType: 'patient_record',
      resourceId: data.id,
      patientId: data.id,
      module: 'records',
      req,
    });
    res.json({ ...data, age: ageFromDob(data.date_of_birth) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function patientsUpdate(req, res) {
  try {
    const data = await updateHmsPatient(req.params.id, req.body || {}, actorFrom(req), req);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientsDeactivate(req, res) {
  try {
    // Admin only — enforced by route requirePortal full + role check below
    if (req.role !== 'Admin' && req.portalAccess !== 'full') {
      return res.status(403).json({ error: 'Only administrators can deactivate patients', code: 'PORTAL_LEVEL_FORBIDDEN' });
    }
    const data = await deactivatePatient(req.params.id, req.body?.reason, actorFrom(req), req);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientsMerge(req, res) {
  // Reuse existing merge; Admin/RecordsOfficer enforced on legacy route — here require full portal
  return mergePatients(req, res);
}

/** REQ-49: list / assign duplicate merge cases */
export async function patientsMergeCasesList(req, res) {
  try {
    const { listMergeCases } = await import('../services/duplicateMergeService.js');
    const mine = req.query.mine === '1' || req.query.mine === 'true';
    const rows = await listMergeCases({
      mineOnly: mine,
      userId: req.user?.id,
      assignedTo: req.query.assigned_to || null,
      status: req.query.status || 'open',
    });
    res.json(rows);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function patientsMergeCasesCreate(req, res) {
  try {
    const { createMergeCase } = await import('../services/duplicateMergeService.js');
    const row = await createMergeCase(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function patientsMergeCasesUpdate(req, res) {
  try {
    const { updateMergeCase } = await import('../services/duplicateMergeService.js');
    const row = await updateMergeCase(req.params.id, req.body || {}, actorFrom(req), req);
    res.json(row);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function patientsRecordsOfficers(req, res) {
  try {
    const { listRecordsOfficers } = await import('../services/duplicateMergeService.js');
    res.json(await listRecordsOfficers());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientsTimeline(req, res) {
  try {
    const flags = normalizeFlags(req.profile || {});
    const pack = await getHmsTimeline(req.params.id, {
      canAccessHiv: Boolean(flags.can_access_hiv) || req.role === 'Admin',
      actor: actorFrom(req),
      req,
    });
    res.json(pack);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
}

/** REQ-104: mother–baby clinical links. */
export async function patientsLinkedFamily(req, res) {
  try {
    const data = await listLinkedFamily(req.params.id);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

/** REQ-134: read-only ICU bed free/occupied summary for OPD/Maternity/Ambulance. */
export async function icuBedSummary(req, res) {
  try {
    const counts = await getExistingModuleCounts().catch(() => null);
    if (counts && (counts.icu_total_beds != null || counts.icu_occupied_beds != null)) {
      const total = Number(counts.icu_total_beds) || 0;
      const occupied = Number(counts.icu_occupied_beds) || 0;
      return res.json({
        total_beds: total,
        occupied_beds: occupied,
        free_beds: Math.max(0, total - occupied),
        source: 'existing_module_counts',
      });
    }
    const [allBeds, occupiedBeds] = await Promise.all([
      supabase.from('icu_beds').select('id', { count: 'exact', head: true }),
      supabase.from('icu_beds').select('id', { count: 'exact', head: true }).eq('status', 'occupied'),
    ]);
    const total = allBeds.count || 0;
    const occupied = occupiedBeds.count || 0;
    res.json({
      total_beds: total,
      occupied_beds: occupied,
      free_beds: Math.max(0, total - occupied),
      source: 'icu_beds',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function patientsExportXlsx(req, res) {
  try {
    const rows = await listPatientsForHms({
      q: req.query.q || '',
      limit: 500,
      actorRole: req.role,
      actorFlags: normalizeFlags(req.profile || req.flags || {}),
    });
    const buffer = await buildExcelBuffer(
      'Patients',
      ['Patient ID', 'Name', 'Sex', 'DOB', 'Phone', 'Insurance', 'Active'],
      rows.map((p) => [
        p.mrn || '',
        p.full_name || '',
        p.sex || '',
        p.date_of_birth || '',
        p.phone || '',
        p.insurance_scheme || 'none',
        p.is_active ? 'yes' : 'no',
      ])
    );
    await writeAuditLog({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      actorRole: req.role,
      action: 'export',
      resourceType: 'patient_list',
      module: 'records',
      metadata: { format: 'xlsx', count: rows.length },
      req,
    });
    sendBinary(res, buffer, {
      filename: 'patients.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function patientsExportPdf(req, res) {
  try {
    const rows = await listPatientsForHms({
      q: req.query.q || '',
      limit: 200,
      actorRole: req.role,
      actorFlags: normalizeFlags(req.profile || req.flags || {}),
    });
    const buffer = await buildPdfBuffer('Patient register', [
      {
        heading: 'Patients',
        table: {
          headers: ['Patient ID', 'Name', 'Sex', 'Phone', 'Insurance'],
          rows: rows.map((p) => [
            p.mrn || '',
            p.full_name || '',
            p.sex || '',
            p.phone || '',
            p.insurance_scheme || 'none',
          ]),
        },
      },
    ]);
    await writeAuditLog({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      actorRole: req.role,
      action: 'export',
      resourceType: 'patient_list',
      module: 'records',
      metadata: { format: 'pdf', count: rows.length },
      req,
    });
    sendBinary(res, buffer, {
      filename: 'patients.pdf',
      contentType: 'application/pdf',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ---------- OPD ----------
export async function opdQueue(req, res) {
  try {
    const rows = await listOpdQueue({
      date: req.query.date || null,
      status: req.query.status || null,
      stage: req.query.stage || null,
    });
    let openByPatient = {};
    try {
      openByPatient = await openReferralsByPatientIds(rows.map((r) => r.patient_id));
    } catch {
      openByPatient = {};
    }
    const withMeta = rows.map((r) => {
      const referral = openByPatient[r.patient_id] || null;
      return {
        ...r,
        wait_min: r.checked_in_at
          ? Math.max(0, Math.round((Date.now() - new Date(r.checked_in_at).getTime()) / 60000))
          : null,
        step_index: opdStatusToStep(r.status),
        steps: OPD_STEPS,
        age: ageFromDob(r.patient?.date_of_birth),
        // REQ-2: surface referred / pending review on queue
        open_referral: referral,
        referral_status_label: referral?.status_label || null,
      };
    });
    res.json(withMeta);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function opdKpis(req, res) {
  try {
    res.json(await getOpdKpis(req.query.date || null));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function opdCheckIn(req, res) {
  try {
    const body = req.body || {};
    const visit = await checkInPatient({
      patientId: body.patient_id,
      doctorId: body.doctor_id,
      appointmentId: body.appointment_id,
      visitDate: body.visit_date,
      visitType: body.visit_type,
      chiefComplaint: body.chief_complaint,
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(visit);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function opdUpdate(req, res) {
  try {
    const visit = await updateOpdVisit({
      id: req.params.id,
      patch: req.body || {},
      actor: actorFrom(req),
      req,
    });
    res.json(visit);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function opdBookFollowUp(req, res) {
  try {
    const appt = await bookFollowUpFromOpd({
      visitId: req.params.id,
      scheduledAt: req.body?.scheduled_at,
      doctorId: req.body?.doctor_id,
      reason: req.body?.reason,
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(appt);
  } catch (err) {
    const status = err.code === 'DOUBLE_BOOK' ? 409 : 400;
    res.status(status).json({ error: err.message, code: err.code });
  }
}

/** REQ-4: OPD → ICU transfer request */
export async function opdRequestIcu(req, res) {
  try {
    const row = await requestIcuFromOpd(req.params.visitId || req.params.id, req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

/** REQ-4: OPD → ambulance request */
export async function opdRequestAmbulance(req, res) {
  try {
    const row = await requestAmbulanceFromOpd(
      req.params.visitId || req.params.id,
      req.body || {},
      actorFrom(req),
      req
    );
    res.status(201).json(row);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

/** REQ-4: latest ICU + ambulance status for visit patient */
export async function opdEmergencyStatus(req, res) {
  try {
    res.json(await getOpdEmergencyStatus(req.params.visitId || req.params.id));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function icd10Search(req, res) {
  res.json(searchIcd10(req.query.q || '', Number(req.query.limit) || 20));
}

export async function staffProviders(req, res) {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, full_name, role, specialty')
      .in('role', ['Doctor', 'Nurse', 'Midwife'])
      .eq('is_active', true)
      .order('full_name');
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ---------- Appointments ----------
export async function appointmentsList(req, res) {
  try {
    const rows = await listAppointments({
      date: req.query.date || null,
      from: req.query.from || null,
      to: req.query.to || null,
      clinic: req.query.clinic || null,
      hmsStatus: req.query.status || null,
      patientId: req.query.patient_id || null,
      defaulters: req.query.defaulters === '1',
      limit: Number(req.query.limit) || 200,
    });
    // REQ-36: Special clinic label always; phones/names for HIV rows need can_access_hiv
    const canHiv = canAccessHiv(req);
    const masked = rows.map((r) => maskHivAppointmentRow(r, canHiv));
    res.json(masked);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function appointmentsKpis(req, res) {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const [day, missed, defaulters] = await Promise.all([
      listAppointments({ date }),
      listAppointments({ date, hmsStatus: 'missed' }),
      listAppointments({ defaulters: true, limit: 500 }),
    ]);
    res.json({
      booked_today: day.filter((a) => ['booked', 'reminded', 'arrived', 'seen'].includes(a.hms_status)).length,
      arrived: day.filter((a) => a.hms_status === 'arrived').length,
      missed_today: missed.length,
      defaulters_to_call: defaulters.length,
      clinics: CLINICS,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function appointmentsBook(req, res) {
  try {
    const body = req.body || {};
    const appt = await bookAppointment({
      patientId: body.patient_id,
      clinic: body.clinic || 'opd',
      doctorId: body.doctor_id || body.provider_id || null,
      scheduledAt: body.scheduled_at || body.slot_start,
      slotStart: body.slot_start || body.scheduled_at,
      slotEnd: body.slot_end,
      reason: body.reason,
      reminderPhone: body.reminder_phone || body.phone,
      reminderSms: body.reminder_sms,
      notes: body.notes,
      sourceModule: body.source_module || body.clinic || 'appointments',
      vaccineCode: body.vaccine_code || body.antigen || null,
      doseNo: body.dose_no != null ? body.dose_no : null,
      allowEarly: Boolean(body.allow_early || body.force),
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(appt);
  } catch (err) {
    const status = err.code === 'DOUBLE_BOOK' ? 409 : err.code === 'IMM_TOO_EARLY' ? 422 : 400;
    res.status(status).json({ error: err.message, code: err.code, meta: err.meta || undefined });
  }
}

export async function appointmentsPatch(req, res) {
  try {
    const body = req.body || {};
    if (body.reschedule) {
      const appt = await rescheduleAppointment({
        id: req.params.id,
        scheduledAt: body.scheduled_at || body.slot_start,
        slotStart: body.slot_start,
        doctorId: body.doctor_id,
        actor: actorFrom(req),
        req,
      });
      return res.json(appt);
    }
    // REQ-21: call-outcome only (no status change)
    if (body.call_outcome && !body.hms_status && !body.status) {
      const { recordAppointmentCallOutcome } = await import('../services/appointmentService.js');
      const appt = await recordAppointmentCallOutcome({
        id: req.params.id,
        callOutcome: body.call_outcome,
        notes: body.call_outcome_notes || body.notes || null,
        actor: actorFrom(req),
        req,
      });
      return res.json(appt);
    }
    if (!body.hms_status && !body.status) {
      return res.status(400).json({ error: 'hms_status, call_outcome, or reschedule required' });
    }
    const hmsStatus = body.hms_status || body.status;
    const patch = {};
    for (const k of ['reason', 'reminder_phone', 'reminder_sms', 'notes', 'clinic']) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    if (body.call_outcome !== undefined) {
      const { normalizeCallOutcome } = await import('../services/defaulterRules.js');
      patch.call_outcome = normalizeCallOutcome(body.call_outcome);
      patch.call_outcome_at = new Date().toISOString();
      if (body.call_outcome_notes !== undefined) patch.call_outcome_notes = body.call_outcome_notes;
    }
    const appt = await updateAppointmentStatus({
      id: req.params.id,
      hmsStatus,
      actor: actorFrom(req),
      req,
      patch,
    });
    res.json(appt);
  } catch (err) {
    const status = err.code === 'DOUBLE_BOOK' ? 409 : 400;
    res.status(status).json({ error: err.message, code: err.code });
  }
}

/**
 * Bulk / day-before SMS reminders (HTML 2.2).
 * Body/query: { date? } — defaults to tomorrow UTC.
 */
export async function appointmentsSendReminders(req, res) {
  try {
    const date = req.body?.date || req.query?.date || null;
    const result = await sendAppointmentReminders({
      date,
      actor: actorFrom(req),
      req,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

/**
 * End-of-day missed rule — MANUAL endpoint (no cron yet).
 * Documented in PHASE1.md.
 */
export async function appointmentsMarkMissed(req, res) {
  try {
    const result = await markMissedEndOfDay({
      asOfDate: req.body?.date || req.query?.date || null,
      actor: actorFrom(req),
      req,
    });
    res.json({
      ...result,
      note: 'Manual mark-missed (cron not ready). Call this after end of day or use per-row status=missed.',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}
