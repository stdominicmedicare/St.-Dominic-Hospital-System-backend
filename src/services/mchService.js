/**
 * Phase 3 MCH services — ANC, Maternity, PNC, Immunization, Family planning.
 * Cross-links: appointments (bookAppointment), pharmacy (dispenseFefo), billing (addChargeLine),
 * baby MRN (registerHmsPatient), encounters.
 */
import { supabase } from '../config/supabase.js';
import { createEncounter } from './encounterService.js';
import { writeAuditLog } from './auditService.js';
import { bookAppointment } from './appointmentService.js';
import { addChargeLine } from './billingService.js';
import { dispenseFefo } from './stockService.js';
import { registerHmsPatient } from './patientHmsService.js';
import { nextDocumentNo } from './documentSequenceService.js';
import {
  eddFromLmp,
  gaWeeksFromLmp,
  ageFromDob,
  evaluateAncHighRisk,
  partographAlert,
  partographOverdue,
  PARTOGRAPH_FHR_INTERVAL_MIN,
  defaultNextAncVisit,
  resolveHighRiskCarePlan,
  buildPncScheduleDates,
  immunizationDoseStatus,
  daysLate,
  fpResupplyDate,
  pncDangerUrgent,
  pncChecklistUrgent,
  summarizePncChecklists,
  addDays,
} from './mchRules.js';
import { isAncVisitDefaulter, normalizeCallOutcome } from './defaulterRules.js';

/** REQ-51: ANC booking-test checklist keys (pending|done). */
export const ANC_BOOKING_TEST_KEYS = ['syphilis', 'hep_b', 'hiv', 'hb', 'blood_group', 'urine'];

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

/** Normalize booking_tests jsonb → all keys present as pending|done. */
export function normalizeBookingTests(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of ANC_BOOKING_TEST_KEYS) {
    const v = String(src[key] || 'pending').toLowerCase();
    out[key] = v === 'done' || v === 'complete' || v === 'completed' ? 'done' : 'pending';
  }
  return out;
}

function boolOrNull(v) {
  if (v == null || v === '') return null;
  return Boolean(v);
}

async function chargeByCode(code, { patientId, sourceModule, sourceTable, sourceId, actor, req, quantity = 1 }) {
  const { data: item } = await supabase
    .from('charge_items')
    .select('*')
    .eq('code', code)
    .eq('is_active', true)
    .maybeSingle();
  if (!item) return null;
  return addChargeLine({
    patientId,
    chargeItemId: item.id,
    description: item.name,
    quantity,
    unitPrice: item.unit_price ?? item.price ?? 0,
    sourceModule,
    sourceTable,
    sourceId,
    createdBy: actor.id,
    actor,
    req,
  });
}

async function patientBrief(id) {
  if (!id) return null;
  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, first_name, last_name, sex, date_of_birth, phone, mrn, blood_group')
    .eq('id', id)
    .maybeSingle();
  return data;
}

// =============================================================================
// ANC
// =============================================================================

export async function getAncKpis() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) {
    return {
      active: data.anc_active || 0,
      visits_today: data.anc_visits_today || 0,
      high_risk: data.anc_high_risk || 0,
      due_2w: data.anc_due_2w || 0,
    };
  }
  const today = todayStr();
  const [active, visits, high, due] = await Promise.all([
    supabase
      .from('anc_pregnancies')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active')
      .is('referred_to_maternity_at', null),
    supabase.from('anc_visits').select('id', { count: 'exact', head: true }).eq('visit_date', today),
    supabase
      .from('anc_pregnancies')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active')
      .is('referred_to_maternity_at', null)
      .eq('high_risk', true),
    supabase
      .from('anc_pregnancies')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active')
      .is('referred_to_maternity_at', null)
      .lte('edd', addDays(today, 14))
      .gte('edd', today),
  ]);
  return {
    active: active.count || 0,
    visits_today: visits.count || 0,
    high_risk: high.count || 0,
    due_2w: due.count || 0,
  };
}

export async function listPregnancies({
  status = 'active',
  q = '',
  patientId = null,
  /** REQ-23: active ANC "today" list excludes maternity referrals unless includeReferred. */
  includeReferred = false,
} = {}) {
  let query = supabase
    .from('anc_pregnancies')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);
  if (status && status !== 'all') query = query.eq('status', status);
  if (patientId) query = query.eq('patient_id', patientId);
  // Exclude transferred/admitted mothers from active ANC queues (keep audit via referred_to_maternity_at).
  if (status === 'active' && !includeReferred) {
    query = query.is('referred_to_maternity_at', null);
  }
  const { data, error } = await query;
  if (error) throw error;
  const rows = data || [];
  const patientIds = [...new Set(rows.map((r) => r.patient_id))];
  const { data: patients } = patientIds.length
    ? await supabase
        .from('profiles')
        .select('id, full_name, date_of_birth, mrn, blood_group, phone')
        .in('id', patientIds)
    : { data: [] };
  const byId = Object.fromEntries((patients || []).map((p) => [p.id, p]));

  const pregIds = rows.map((r) => r.id);
  const { data: visits } = pregIds.length
    ? await supabase
        .from('anc_visits')
        .select('pregnancy_id, visit_no, visit_date, next_visit_date')
        .in('pregnancy_id', pregIds)
        .order('visit_date', { ascending: false })
    : { data: [] };
  const latestByPreg = {};
  for (const v of visits || []) {
    if (!latestByPreg[v.pregnancy_id]) latestByPreg[v.pregnancy_id] = v;
  }

  return rows
    .map((r) => {
      const p = byId[r.patient_id];
      const latest = latestByPreg[r.id];
      return {
        ...r,
        booking_tests: normalizeBookingTests(r.booking_tests),
        patient: p || null,
        age: ageFromDob(p?.date_of_birth),
        ga_weeks: gaWeeksFromLmp(r.lmp),
        latest_visit: latest || null,
      };
    })
    .filter((r) => {
      if (!q) return true;
      const s = q.toLowerCase();
      return (
        (r.anc_no || '').toLowerCase().includes(s) ||
        (r.patient?.full_name || '').toLowerCase().includes(s) ||
        (r.patient?.mrn || '').toLowerCase().includes(s)
      );
    });
}

export async function registerPregnancy(body = {}, actor = {}, req = null) {
  if (!body.patient_id) throw new Error('patient_id is required');
  const lmp = body.lmp || null;
  const edd = body.edd || eddFromLmp(lmp);
  const patient = await patientBrief(body.patient_id);
  const age = ageFromDob(patient?.date_of_birth);
  const risk = evaluateAncHighRisk({
    age,
    hb: body.hb_g_dl,
    previousCs: Boolean(body.previous_cs),
    multiplePregnancy: Boolean(body.multiple_pregnancy),
  });

  const ancNo = await nextDocumentNo('anc');
  // REQ-51: seed booking-test checklist; mark done when registration already captured the value
  const bookingSeed = normalizeBookingTests(body.booking_tests);
  if (body.blood_group || patient?.blood_group) bookingSeed.blood_group = 'done';
  if (body.hb_g_dl != null && body.hb_g_dl !== '') bookingSeed.hb = 'done';
  if (body.hiv_status) bookingSeed.hiv = 'done';
  if (body.syphilis_status) bookingSeed.syphilis = 'done';

  const payload = {
    patient_id: body.patient_id,
    anc_no: ancNo,
    lmp,
    edd,
    gravida: body.gravida != null ? parseInt(body.gravida, 10) : null,
    para: body.para != null ? parseInt(body.para, 10) : null,
    blood_group: body.blood_group || patient?.blood_group || null,
    hiv_status: body.hiv_status || null,
    syphilis_status: body.syphilis_status || null,
    hb_g_dl: body.hb_g_dl != null ? Number(body.hb_g_dl) : null,
    previous_complications: body.previous_complications || null,
    husband_name: body.husband_name || null,
    next_of_kin: body.next_of_kin || null,
    multiple_pregnancy: Boolean(body.multiple_pregnancy),
    previous_cs: Boolean(body.previous_cs),
    high_risk: risk.high_risk,
    high_risk_reasons: risk.reasons,
    risk_notes: body.risk_notes || (risk.reasons.length ? risk.reasons.join('; ') : null),
    booking_tests: bookingSeed,
    status: 'active',
    created_by: actor.id || null,
  };

  let { data, error } = await supabase.from('anc_pregnancies').insert(payload).select('*').single();
  if (error && /booking_tests|column .* does not exist/i.test(error.message || '')) {
    const { booking_tests: _bt, ...withoutChecklist } = payload;
    ({ data, error } = await supabase.from('anc_pregnancies').insert(withoutChecklist).select('*').single());
  }
  if (error) throw error;

  const encounter = await createEncounter({
    patientId: body.patient_id,
    module: 'anc',
    staffId: actor.id,
    status: 'in_progress',
    metadata: { anc_no: ancNo, pregnancy_id: data.id },
    sourceTable: 'anc_pregnancies',
    sourceId: data.id,
  });
  await supabase.from('anc_pregnancies').update({ encounter_id: encounter.id }).eq('id', data.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'anc_pregnancy',
    resourceId: data.id,
    patientId: body.patient_id,
    module: 'anc',
    after: data,
    req,
  });

  return {
    ...data,
    booking_tests: normalizeBookingTests(data.booking_tests || bookingSeed),
    encounter_id: encounter.id,
    patient,
  };
}

/** REQ-53: update EDD from dating scan (or manual override). REQ-54: birth plan / Td history. */
export async function updatePregnancy(pregnancyId, body = {}, actor = {}, req = null) {
  if (!pregnancyId) throw new Error('pregnancy_id is required');
  const { data: before, error: bErr } = await supabase
    .from('anc_pregnancies')
    .select('*')
    .eq('id', pregnancyId)
    .single();
  if (bErr || !before) throw new Error('Pregnancy not found');

  const updates = { updated_at: new Date().toISOString() };

  if (body.edd != null && String(body.edd).trim()) {
    updates.edd = String(body.edd).slice(0, 10);
    updates.edd_source = body.edd_source || (body.dating_scan_date ? 'dating_scan' : 'manual');
  }
  if (body.dating_scan_date != null) {
    updates.dating_scan_date = body.dating_scan_date ? String(body.dating_scan_date).slice(0, 10) : null;
  }
  if (body.dating_scan_ga_weeks != null && body.dating_scan_ga_weeks !== '') {
    updates.dating_scan_ga_weeks = Number(body.dating_scan_ga_weeks);
  }
  if (body.edd_source) updates.edd_source = String(body.edd_source);

  // Birth plan (REQ-54)
  for (const k of [
    'birth_plan_facility',
    'birth_plan_transport',
    'birth_plan_companion',
    'birth_plan_emergency_funds',
  ]) {
    if (body[k] !== undefined) updates[k] = body[k] || null;
  }

  // Td history (REQ-54) — replace array when provided
  if (Array.isArray(body.td_history)) {
    updates.td_history = body.td_history.map((d, i) => ({
      dose_no: d.dose_no != null ? parseInt(d.dose_no, 10) : i + 1,
      given_date: d.given_date ? String(d.given_date).slice(0, 10) : null,
      notes: d.notes || null,
    }));
  } else if (body.td_dose_no != null && body.td_given_date) {
    const existing = Array.isArray(before.td_history) ? [...before.td_history] : [];
    const doseNo = parseInt(body.td_dose_no, 10);
    const idx = existing.findIndex((d) => Number(d.dose_no) === doseNo);
    const entry = {
      dose_no: doseNo,
      given_date: String(body.td_given_date).slice(0, 10),
      notes: body.td_notes || null,
    };
    if (idx >= 0) existing[idx] = entry;
    else existing.push(entry);
    updates.td_history = existing.sort((a, b) => Number(a.dose_no) - Number(b.dose_no));
  }

  // REQ-51: booking-test checklist toggle (merge into existing)
  if (body.booking_tests != null && typeof body.booking_tests === 'object') {
    updates.booking_tests = normalizeBookingTests({
      ...normalizeBookingTests(before.booking_tests),
      ...body.booking_tests,
    });
  }

  let { data, error } = await supabase
    .from('anc_pregnancies')
    .update(updates)
    .eq('id', pregnancyId)
    .select('*')
    .single();
  if (error && /booking_tests|column .* does not exist|PGRST204/i.test(error.message || '')) {
    // Fallback if migration not applied yet — still allow EDD / birth-plan updates
    const { booking_tests: _bt, ...withoutChecklist } = updates;
    if (Object.keys(withoutChecklist).length <= 1) {
      throw new Error(
        'booking_tests column missing — apply backend/supabase/migrations/20261216_easy_ni_batch2.sql'
      );
    }
    ({ data, error } = await supabase
      .from('anc_pregnancies')
      .update(withoutChecklist)
      .eq('id', pregnancyId)
      .select('*')
      .single());
  }
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'anc_pregnancy',
    resourceId: pregnancyId,
    patientId: before.patient_id,
    module: 'anc',
    before,
    after: data,
    req,
  });

  const patient = await patientBrief(before.patient_id);
  return {
    ...data,
    booking_tests: normalizeBookingTests(data.booking_tests),
    patient,
  };
}

export async function listAncVisits(pregnancyId) {
  const { data, error } = await supabase
    .from('anc_visits')
    .select('*')
    .eq('pregnancy_id', pregnancyId)
    .order('visit_no', { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function saveAncVisit(body = {}, actor = {}, req = null) {
  if (!body.pregnancy_id) throw new Error('pregnancy_id is required');
  const { data: preg } = await supabase.from('anc_pregnancies').select('*').eq('id', body.pregnancy_id).single();
  if (!preg) throw new Error('Pregnancy not found');

  const patient = await patientBrief(preg.patient_id);
  const age = ageFromDob(patient?.date_of_birth);
  const visitDate = body.visit_date || todayStr();
  const ga = body.gestational_age_weeks != null ? Number(body.gestational_age_weeks) : gaWeeksFromLmp(preg.lmp, visitDate);

  const risk = evaluateAncHighRisk({
    age,
    bpSystolic: body.bp_systolic,
    bpDiastolic: body.bp_diastolic,
    hb: body.hb_g_dl != null ? body.hb_g_dl : preg.hb_g_dl,
    previousCs: preg.previous_cs,
    multiplePregnancy: preg.multiple_pregnancy,
    extraReasons: preg.high_risk_reasons,
  });

  const existingVisits = await listAncVisits(preg.id);
  const visitNo = body.visit_no != null ? parseInt(body.visit_no, 10) : (existingVisits.length || 0) + 1;

  // REQ-1: high-risk / critical → block routine auto-book; require care plan + shorter interval
  let nextVisit = null;
  let carePlan = null;
  if (risk.high_risk) {
    carePlan = resolveHighRiskCarePlan({
      fromDate: visitDate,
      carePlanActions: body.care_plan_actions,
      carePlanIntervalDays: body.care_plan_interval_days,
      nextVisitDate: body.next_visit_date || null,
    });
    nextVisit = carePlan.nextVisitDate;
  } else {
    nextVisit = body.next_visit_date || defaultNextAncVisit(visitDate, { highRisk: false });
  }

  const payload = {
    pregnancy_id: preg.id,
    visit_no: visitNo,
    visit_date: visitDate,
    gestational_age_weeks: ga,
    weight_kg: body.weight_kg != null ? Number(body.weight_kg) : null,
    bp_systolic: body.bp_systolic != null ? parseInt(body.bp_systolic, 10) : null,
    bp_diastolic: body.bp_diastolic != null ? parseInt(body.bp_diastolic, 10) : null,
    fundal_height_cm: body.fundal_height_cm != null ? Number(body.fundal_height_cm) : null,
    fetal_heart_rate: body.fetal_heart_rate != null ? parseInt(body.fetal_heart_rate, 10) : null,
    presentation: body.presentation || null,
    oedema: body.oedema || null,
    // REQ-52: optional urine protein (pre-eclampsia screening)
    urine_protein: body.urine_protein != null && String(body.urine_protein).trim()
      ? String(body.urine_protein).trim().slice(0, 40)
      : null,
    iptp_given: Boolean(body.iptp_given),
    iron_folate_given: Boolean(body.iron_folate_given),
    td_given: Boolean(body.td_given),
    bed_net_given: Boolean(body.bed_net_given),
    danger_signs: body.danger_signs || body.notes || null,
    next_visit_date: nextVisit,
    notes: body.notes || null,
    created_by: actor.id || null,
    care_plan_actions: carePlan?.actions || body.care_plan_actions || null,
    care_plan_interval_days: carePlan?.intervalDays ?? (body.care_plan_interval_days != null
      ? parseInt(body.care_plan_interval_days, 10)
      : null),
    care_plan_recorded_at: carePlan ? new Date().toISOString() : null,
  };

  let { data: visit, error } = await supabase.from('anc_visits').insert(payload).select('*').single();
  if (error && /care_plan_|urine_protein|column .* does not exist/i.test(error.message || '')) {
    const {
      care_plan_actions: _a,
      care_plan_interval_days: _i,
      care_plan_recorded_at: _r,
      urine_protein: _u,
      ...withoutNewCols
    } = payload;
    ({ data: visit, error } = await supabase
      .from('anc_visits')
      .insert(withoutNewCols)
      .select('*')
      .single());
    // Retry with urine_protein if only care_plan columns were missing
    if (error && payload.urine_protein != null && !/urine_protein/i.test(error.message || '')) {
      ({ data: visit, error } = await supabase
        .from('anc_visits')
        .insert({ ...withoutNewCols, urine_protein: payload.urine_protein })
        .select('*')
        .single());
    }
  }
  if (error) throw error;

  const pregUpdates = {
    high_risk: risk.high_risk,
    high_risk_reasons: risk.reasons,
    risk_notes: risk.reasons.join('; ') || preg.risk_notes,
    hb_g_dl: body.hb_g_dl != null ? Number(body.hb_g_dl) : preg.hb_g_dl,
    updated_at: new Date().toISOString(),
  };
  // REQ-54: persist birth plan on visit save when provided
  for (const k of [
    'birth_plan_facility',
    'birth_plan_transport',
    'birth_plan_companion',
    'birth_plan_emergency_funds',
  ]) {
    if (body[k] !== undefined) pregUpdates[k] = body[k] || null;
  }
  // REQ-51: optional checklist updates alongside visit; urine protein implies urine test done
  const bookingMerge =
    body.booking_tests != null && typeof body.booking_tests === 'object'
      ? { ...body.booking_tests }
      : {};
  if (payload.urine_protein) bookingMerge.urine = 'done';
  if (Object.keys(bookingMerge).length) {
    pregUpdates.booking_tests = normalizeBookingTests({
      ...normalizeBookingTests(preg.booking_tests),
      ...bookingMerge,
    });
  }
  // Append today's Td dose to pregnancy history when marked given
  if (body.td_given) {
    const existing = Array.isArray(preg.td_history) ? [...preg.td_history] : [];
    const doseNo =
      body.td_dose_no != null
        ? parseInt(body.td_dose_no, 10)
        : existing.length
          ? Math.max(...existing.map((d) => Number(d.dose_no) || 0)) + 1
          : 1;
    if (!existing.some((d) => Number(d.dose_no) === doseNo && d.given_date === visitDate)) {
      existing.push({ dose_no: doseNo, given_date: visitDate, notes: body.td_notes || 'Given at ANC visit' });
      pregUpdates.td_history = existing.sort((a, b) => Number(a.dose_no) - Number(b.dose_no));
    }
  }
  {
    let { error: pregUpErr } = await supabase.from('anc_pregnancies').update(pregUpdates).eq('id', preg.id);
    if (pregUpErr && /booking_tests|td_history|birth_plan_|column .* does not exist/i.test(pregUpErr.message || '')) {
      const {
        booking_tests: _bt,
        td_history: _td,
        birth_plan_facility: _f,
        birth_plan_transport: _t,
        birth_plan_companion: _c,
        birth_plan_emergency_funds: _e,
        ...legacyPreg
      } = pregUpdates;
      ({ error: pregUpErr } = await supabase.from('anc_pregnancies').update(legacyPreg).eq('id', preg.id));
    }
    if (pregUpErr) throw pregUpErr;
  }

  let appointment = null;
  if (nextVisit) {
    appointment = await bookAppointment({
      patientId: preg.patient_id,
      clinic: 'anc',
      scheduledAt: `${nextVisit}T09:00:00.000Z`,
      reason: `ANC ${visitNo + 1}`,
      sourceModule: 'anc',
      actor,
      req,
    });
    await supabase.from('anc_visits').update({ appointment_id: appointment.id }).eq('id', visit.id);
  }

  const encounter = await createEncounter({
    patientId: preg.patient_id,
    module: 'anc',
    staffId: actor.id,
    status: 'done',
    metadata: { visit_no: visitNo, pregnancy_id: preg.id },
    sourceTable: 'anc_visits',
    sourceId: visit.id,
  });
  await supabase.from('anc_visits').update({ encounter_id: encounter.id }).eq('id', visit.id);

  let charge = null;
  try {
    charge = await chargeByCode('ANC-VISIT', {
      patientId: preg.patient_id,
      sourceModule: 'anc',
      sourceTable: 'anc_visits',
      sourceId: visit.id,
      actor,
      req,
    });
  } catch {
    /* billing optional if not migrated */
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'anc_visit',
    resourceId: visit.id,
    patientId: preg.patient_id,
    module: 'anc',
    after: visit,
    req,
  });

  return {
    visit: { ...visit, appointment_id: appointment?.id || null, encounter_id: encounter.id },
    pregnancy: { ...preg, high_risk: risk.high_risk, high_risk_reasons: risk.reasons },
    appointment,
    charge,
    high_risk: risk,
  };
}

export async function listAncDefaulters() {
  const today = todayStr();
  // Same definition as isAncVisitDefaulter (REQ-21): active + not referred + missed next_visit_date.
  const active = await listPregnancies({ status: 'active' });
  const defaulters = [];
  for (const p of active) {
    if (!isAncVisitDefaulter(p, today)) continue;
    const next = p.latest_visit?.next_visit_date;
    defaulters.push({
      ...p,
      days_late: daysLate(next, today),
      missed_date: next,
      list_label: 'Missed / defaulters',
      defaulter_kind: 'anc_next_visit',
    });
  }
  return defaulters.sort((a, b) => b.days_late - a.days_late);
}

/** REQ-21: record tracing call outcome on an ANC defaulter pregnancy. */
export async function recordAncDefaulterCall(pregnancyId, body = {}, actor = {}, req = null) {
  const outcome = normalizeCallOutcome(body.call_outcome || body.outcome);
  if (!outcome) throw new Error('call_outcome is required');
  const { data: before } = await supabase.from('anc_pregnancies').select('*').eq('id', pregnancyId).single();
  if (!before) throw new Error('Pregnancy not found');
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('anc_pregnancies')
    .update({
      defaulter_call_outcome: outcome,
      defaulter_call_outcome_at: now,
      defaulter_call_notes: body.notes || body.call_outcome_notes || null,
      updated_at: now,
    })
    .eq('id', pregnancyId)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'anc_pregnancy',
    resourceId: pregnancyId,
    patientId: before.patient_id,
    module: 'anc',
    before,
    after: data,
    metadata: { defaulter_call_outcome: outcome },
    req,
  });
  return data;
}

export async function referToMaternity(pregnancyId, actor = {}, req = null) {
  const { data: preg } = await supabase.from('anc_pregnancies').select('*').eq('id', pregnancyId).single();
  if (!preg) throw new Error('Pregnancy not found');
  const { data, error } = await supabase
    .from('anc_pregnancies')
    .update({
      referred_to_maternity_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', pregnancyId)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'anc_pregnancy',
    resourceId: pregnancyId,
    patientId: preg.patient_id,
    module: 'anc',
    before: preg,
    after: data,
    metadata: { referred_to_maternity: true },
    req,
  });
  return data;
}

// =============================================================================
// Maternity
// =============================================================================

export async function getMaternityKpis() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) {
    return {
      in_labour: data.maternity_in_labour || 0,
      deliveries_today: data.deliveries_today || 0,
      deliveries_mtd: data.deliveries_mtd || 0,
      beds_free: Math.max(0, 4 - (data.maternity_in_labour || 0)),
    };
  }
  return { in_labour: 0, deliveries_today: 0, deliveries_mtd: 0, beds_free: 4 };
}

export async function listLabourBoard() {
  const { data, error } = await supabase
    .from('maternity_admissions')
    .select('*')
    .in('status', ['in_labour'])
    .order('admitted_at', { ascending: true });
  if (error) throw error;
  const rows = data || [];
  const enriched = [];
  for (const row of rows) {
    const patient = await patientBrief(row.patient_id);
    let pregnancy = null;
    if (row.pregnancy_id) {
      const { data: preg } = await supabase.from('anc_pregnancies').select('*').eq('id', row.pregnancy_id).maybeSingle();
      pregnancy = preg;
    }
    enriched.push({
      ...row,
      patient,
      pregnancy,
      ga_weeks: row.gestational_age_weeks || gaWeeksFromLmp(pregnancy?.lmp),
    });
  }
  // Fill free beds L1–L4
  const occupiedBeds = new Set(enriched.map((r) => r.bed).filter(Boolean));
  const board = [];
  for (let i = 1; i <= 4; i += 1) {
    const bed = `L${i}`;
    const occ = enriched.find((r) => r.bed === bed);
    board.push(occ || { bed, status: 'free' });
  }
  // Also include admissions without bed labels
  for (const r of enriched) {
    if (!r.bed || !/^L[1-4]$/.test(r.bed)) board.push(r);
  }
  return board;
}

export async function admitToLabour(body = {}, actor = {}, req = null) {
  if (!body.patient_id) throw new Error('patient_id is required');
  let pregnancyId = body.pregnancy_id || null;
  let pregnancy = null;
  if (pregnancyId) {
    const { data } = await supabase.from('anc_pregnancies').select('*').eq('id', pregnancyId).single();
    pregnancy = data;
  } else {
    const { data } = await supabase
      .from('anc_pregnancies')
      .select('*')
      .eq('patient_id', body.patient_id)
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    pregnancy = data;
    pregnancyId = data?.id || null;
  }

  const bed = body.bed || null;
  const payload = {
    patient_id: body.patient_id,
    pregnancy_id: pregnancyId,
    ward: body.ward || 'Labour',
    bed,
    gestational_age_weeks:
      body.gestational_age_weeks != null
        ? Number(body.gestational_age_weeks)
        : gaWeeksFromLmp(pregnancy?.lmp),
    membranes: body.membranes || null,
    cervix_cm: body.cervix_cm != null ? Number(body.cervix_cm) : null,
    contractions_per_10min:
      body.contractions_per_10min != null ? parseInt(body.contractions_per_10min, 10) : null,
    fhr: body.fhr != null ? parseInt(body.fhr, 10) : null,
    notes: body.notes || null,
    status: 'in_labour',
    created_by: actor.id || null,
  };

  const { data, error } = await supabase.from('maternity_admissions').insert(payload).select('*').single();
  if (error) throw error;

  // REQ-23: stamp referral so mother drops off active ANC "today" list (status stays active until delivery).
  if (pregnancyId) {
    const referredAt = new Date().toISOString();
    await supabase
      .from('anc_pregnancies')
      .update({
        referred_to_maternity_at: referredAt,
        updated_at: referredAt,
      })
      .eq('id', pregnancyId);
    await writeAuditLog({
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'update',
      resourceType: 'anc_pregnancy',
      resourceId: pregnancyId,
      patientId: body.patient_id,
      module: 'maternity',
      before: pregnancy,
      after: { ...(pregnancy || {}), referred_to_maternity_at: referredAt },
      metadata: { referred_to_maternity: true, via: 'admit_to_labour' },
      req,
    });
  }

  const encounter = await createEncounter({
    patientId: body.patient_id,
    module: 'maternity',
    staffId: actor.id,
    status: 'in_progress',
    metadata: { admission_id: data.id, bed },
    sourceTable: 'maternity_admissions',
    sourceId: data.id,
  });
  await supabase.from('maternity_admissions').update({ encounter_id: encounter.id }).eq('id', data.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'maternity_admission',
    resourceId: data.id,
    patientId: body.patient_id,
    module: 'maternity',
    after: data,
    req,
  });

  return { ...data, pregnancy, encounter_id: encounter.id };
}

export async function addPartographEntry(admissionId, body = {}, actor = {}, req = null) {
  const { data: adm } = await supabase.from('maternity_admissions').select('*').eq('id', admissionId).single();
  if (!adm) throw new Error('Admission not found');
  const hours =
    body.hours_in_labour != null
      ? Number(body.hours_in_labour)
      : (Date.now() - new Date(adm.admitted_at).getTime()) / 3600000;
  const alert = partographAlert({
    fhr: body.fhr != null ? parseInt(body.fhr, 10) : null,
    cervixCm: body.cervix_cm != null ? Number(body.cervix_cm) : null,
    hoursInLabour: hours,
    bpSystolic: body.bp_systolic != null ? parseInt(body.bp_systolic, 10) : null,
    pulse: body.pulse != null ? parseInt(body.pulse, 10) : null,
  });

  const payload = {
    admission_id: admissionId,
    recorded_at: body.recorded_at || new Date().toISOString(),
    cervix_cm: body.cervix_cm != null ? Number(body.cervix_cm) : null,
    fhr: body.fhr != null ? parseInt(body.fhr, 10) : null,
    contractions_per_10min:
      body.contractions_per_10min != null ? parseInt(body.contractions_per_10min, 10) : null,
    bp_systolic: body.bp_systolic != null ? parseInt(body.bp_systolic, 10) : null,
    bp_diastolic: body.bp_diastolic != null ? parseInt(body.bp_diastolic, 10) : null,
    pulse: body.pulse != null ? parseInt(body.pulse, 10) : null,
    alert: alert.alert,
    notes: body.notes || null,
    created_by: actor.id || null,
  };

  const { data, error } = await supabase.from('partograph_entries').insert(payload).select('*').single();
  if (error) throw error;

  await supabase
    .from('maternity_admissions')
    .update({
      cervix_cm: payload.cervix_cm ?? adm.cervix_cm,
      fhr: payload.fhr ?? adm.fhr,
      contractions_per_10min: payload.contractions_per_10min ?? adm.contractions_per_10min,
      next_check_at: new Date(Date.now() + PARTOGRAPH_FHR_INTERVAL_MIN * 60000).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', admissionId);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'partograph_entry',
    resourceId: data.id,
    patientId: adm.patient_id,
    module: 'maternity',
    after: data,
    req,
  });

  const nextCheckAt = new Date(Date.now() + PARTOGRAPH_FHR_INTERVAL_MIN * 60000).toISOString();
  return {
    ...data,
    urgent: alert.urgent,
    expected_cervix_cm: alert.expected_cervix ?? alert.expected_cervix_cm ?? null,
    hours_in_labour: Math.round(hours * 10) / 10,
    next_check_at: nextCheckAt,
    interval_min: PARTOGRAPH_FHR_INTERVAL_MIN,
  };
}

export async function listPartograph(admissionId) {
  const [{ data, error }, { data: adm }] = await Promise.all([
    supabase
      .from('partograph_entries')
      .select('*')
      .eq('admission_id', admissionId)
      .order('recorded_at', { ascending: true }),
    supabase
      .from('maternity_admissions')
      .select('id, next_check_at, admitted_at, cervix_cm, fhr')
      .eq('id', admissionId)
      .maybeSingle(),
  ]);
  if (error) throw error;
  const entries = data || [];
  const last = entries.length ? entries[entries.length - 1] : null;
  const overdue = partographOverdue({
    nextCheckAt: adm?.next_check_at || null,
    lastRecordedAt: last?.recorded_at || null,
  });
  return {
    entries,
    next_check_at: adm?.next_check_at || overdue.due_at,
    overdue: overdue.overdue,
    minutes_overdue: overdue.minutes_overdue,
    interval_min: overdue.interval_min,
    fhr_alert_low: 110,
    fhr_alert_high: 160,
  };
}

export async function saveDelivery(body = {}, actor = {}, req = null) {
  if (!body.admission_id) throw new Error('admission_id is required');
  const { data: adm } = await supabase.from('maternity_admissions').select('*').eq('id', body.admission_id).single();
  if (!adm) throw new Error('Admission not found');

  // REQ-84: dual-identifier before recording delivery
  if (!body.skip_dual_id) {
    const { requireDualId } = await import('./dualIdService.js');
    await requireDualId({
      body: body.dual_id || body,
      patientId: adm.patient_id,
      action: 'delivery',
      module: 'maternity',
      resourceType: 'maternity_admission',
      resourceId: adm.id,
      actor,
      req,
    });
  }

  const deliveredAt = body.delivered_at || new Date().toISOString();
  const deliveryDate = deliveredAt.slice(0, 10);

  // REQ-56: third-stage management + maternal post-birth vitals
  const deliveryPayload = {
    admission_id: adm.id,
    delivered_at: deliveredAt,
    mode: body.mode || 'svd',
    outcome: body.outcome || 'live_birth',
    complications: body.complications || null,
    attendant: body.attendant || null,
    blood_loss_ml: body.blood_loss_ml != null ? parseInt(body.blood_loss_ml, 10) : null,
    placenta_complete: body.placenta_complete != null ? Boolean(body.placenta_complete) : null,
    third_stage_oxytocin: boolOrNull(body.third_stage_oxytocin),
    third_stage_cct: boolOrNull(body.third_stage_cct),
    third_stage_uterine_massage: boolOrNull(body.third_stage_uterine_massage),
    third_stage_notes: body.third_stage_notes ? String(body.third_stage_notes).slice(0, 500) : null,
    mother_post_bp_systolic:
      body.mother_post_bp_systolic != null && body.mother_post_bp_systolic !== ''
        ? parseInt(body.mother_post_bp_systolic, 10)
        : null,
    mother_post_bp_diastolic:
      body.mother_post_bp_diastolic != null && body.mother_post_bp_diastolic !== ''
        ? parseInt(body.mother_post_bp_diastolic, 10)
        : null,
    mother_post_pulse:
      body.mother_post_pulse != null && body.mother_post_pulse !== ''
        ? parseInt(body.mother_post_pulse, 10)
        : null,
    mother_post_temp_c:
      body.mother_post_temp_c != null && body.mother_post_temp_c !== ''
        ? Number(body.mother_post_temp_c)
        : null,
    notes: body.notes || null,
    created_by: actor.id || null,
  };

  let { data: delivery, error } = await supabase
    .from('deliveries')
    .insert(deliveryPayload)
    .select('*')
    .single();
  if (error && /third_stage_|mother_post_|column .* does not exist/i.test(error.message || '')) {
    const {
      third_stage_oxytocin: _o,
      third_stage_cct: _c,
      third_stage_uterine_massage: _m,
      third_stage_notes: _n,
      mother_post_bp_systolic: _s,
      mother_post_bp_diastolic: _d,
      mother_post_pulse: _p,
      mother_post_temp_c: _t,
      ...legacyDelivery
    } = deliveryPayload;
    ({ data: delivery, error } = await supabase
      .from('deliveries')
      .insert(legacyDelivery)
      .select('*')
      .single());
  }
  if (error) throw error;

  await supabase
    .from('maternity_admissions')
    .update({ status: 'delivered', updated_at: new Date().toISOString() })
    .eq('id', adm.id);

  if (adm.pregnancy_id) {
    await supabase
      .from('anc_pregnancies')
      .update({ status: 'delivered', updated_at: new Date().toISOString() })
      .eq('id', adm.pregnancy_id);
  }

  const mother = await patientBrief(adm.patient_id);
  let newborn = null;
  let babyPatient = null;
  let vaccineCard = [];
  let pncSchedule = [];

  const nb = body.newborn || {};
  const isLive = (body.outcome || 'live_birth') === 'live_birth';

  if (isLive) {
    // Baby gets OWN patient record linked to mother (REQ-90: Twin 1/2 + rename keeps same MRN/CH)
    const motherSurname = (mother?.last_name || mother?.full_name || 'Baby').split(/\s+/).pop();
    const twinIndexRaw = nb.twin_index != null && nb.twin_index !== '' ? parseInt(nb.twin_index, 10) : null;
    const twinIndex = twinIndexRaw === 1 || twinIndexRaw === 2 ? twinIndexRaw : null;
    const babyFirst =
      (nb.first_name && String(nb.first_name).trim()) ||
      (twinIndex != null ? `Twin ${twinIndex}` : 'Baby');
    const babyLast = (nb.last_name && String(nb.last_name).trim()) || `of ${motherSurname}`;
    babyPatient = await registerHmsPatient(
      {
        first_name: babyFirst,
        last_name: babyLast,
        sex: nb.sex === 'female' ? 'female' : nb.sex === 'male' ? 'male' : 'unknown',
        date_of_birth: deliveryDate,
        next_of_kin: mother?.full_name || null,
        next_of_kin_phone: mother?.phone || null,
        data_consent: true,
        force_duplicate: true,
      },
      actor,
      req
    );

    const weightG =
      nb.birth_weight_g != null
        ? parseInt(nb.birth_weight_g, 10)
        : nb.weight_kg != null
          ? Math.round(Number(nb.weight_kg) * 1000)
          : null;

    // REQ-55: essential newborn care (vit K, eye care, breastfeeding, kangaroo)
    const newbornPayload = {
      delivery_id: delivery.id,
      sex: nb.sex || null,
      birth_weight_g: weightG,
      apgar_1: nb.apgar_1 != null ? parseInt(nb.apgar_1, 10) : null,
      apgar_5: nb.apgar_5 != null ? parseInt(nb.apgar_5, 10) : null,
      linked_patient_id: babyPatient.id,
      mother_patient_id: adm.patient_id,
      twin_index: twinIndex,
      bcg_given: Boolean(nb.bcg_given),
      opv0_given: Boolean(nb.opv0_given),
      vitamin_k_given: Boolean(nb.vitamin_k_given),
      eye_care_given: Boolean(nb.eye_care_given),
      breastfeeding_initiated: Boolean(nb.breastfeeding_initiated),
      kangaroo_care: Boolean(nb.kangaroo_care),
      notes: nb.notes || null,
    };
    let { data: n, error: nErr } = await supabase
      .from('newborns')
      .insert(newbornPayload)
      .select('*')
      .single();
    if (nErr && /vitamin_k|eye_care|breastfeeding_initiated|kangaroo_care|twin_index|column .* does not exist/i.test(nErr.message || '')) {
      const {
        vitamin_k_given: _vk,
        eye_care_given: _ec,
        breastfeeding_initiated: _bf,
        kangaroo_care: _kc,
        twin_index: _ti,
        ...legacyNb
      } = newbornPayload;
      // Retry without newer columns; if twin_index alone fails, drop only that
      ({ data: n, error: nErr } = await supabase.from('newborns').insert(legacyNb).select('*').single());
      if (nErr && /vitamin_k|eye_care|breastfeeding_initiated|kangaroo_care|column .* does not exist/i.test(nErr.message || '')) {
        const retryPayload = { ...newbornPayload };
        delete retryPayload.vitamin_k_given;
        delete retryPayload.eye_care_given;
        delete retryPayload.breastfeeding_initiated;
        delete retryPayload.kangaroo_care;
        delete retryPayload.twin_index;
        ({ data: n, error: nErr } = await supabase.from('newborns').insert(retryPayload).select('*').single());
      }
    }
    if (nErr) throw nErr;
    newborn = n;

    // Create PNC schedule + appointments
    const scheduleDates = buildPncScheduleDates(deliveryDate);
    for (const s of scheduleDates) {
      let appointment = null;
      try {
        appointment = await bookAppointment({
          patientId: adm.patient_id,
          clinic: 'pnc',
          scheduledAt: `${s.due_date}T09:00:00.000Z`,
          reason: s.label,
          sourceModule: 'maternity',
          notes: `Baby ${babyPatient.mrn || babyPatient.id}`,
          actor,
          req,
        });
      } catch {
        /* continue */
      }
      const { data: sched } = await supabase
        .from('pnc_schedules')
        .insert({
          mother_id: adm.patient_id,
          newborn_id: newborn.id,
          baby_patient_id: babyPatient.id,
          delivery_id: delivery.id,
          visit_code: s.visit_code,
          due_date: s.due_date,
          status: 'booked',
          appointment_id: appointment?.id || null,
        })
        .select('*')
        .single();
      if (sched) pncSchedule.push(sched);
    }

    // Create immunization card from schedule
    vaccineCard = await createImmunizationCardForChild(babyPatient.id, deliveryDate, actor, req, {
      bcgGiven: Boolean(nb.bcg_given),
      opv0Given: Boolean(nb.opv0_given),
    });

    // REQ-8: HEI enroll when mother HIV-positive (gated tables; soft-fail if migration pending)
    try {
      let motherHiv = null;
      if (adm.pregnancy_id) {
        const { data: preg } = await supabase
          .from('anc_pregnancies')
          .select('hiv_status')
          .eq('id', adm.pregnancy_id)
          .maybeSingle();
        motherHiv = preg?.hiv_status;
      }
      if (String(motherHiv || '').toLowerCase() === 'positive') {
        const { enrollHeiFromDelivery } = await import('./heiService.js');
        await enrollHeiFromDelivery({
          babyPatientId: babyPatient.id,
          motherPatientId: adm.patient_id,
          deliveryId: delivery.id,
          newbornId: newborn.id,
          dob: deliveryDate,
          actor,
          req,
        });
      }
    } catch {
      /* HEI optional until migration / HIV portal */
    }
  }

  // Delivery charge
  let charge = null;
  try {
    charge = await chargeByCode('MAT-DELIVERY', {
      patientId: adm.patient_id,
      sourceModule: 'maternity',
      sourceTable: 'deliveries',
      sourceId: delivery.id,
      actor,
      req,
    });
    if (charge?.line?.id) {
      await supabase.from('deliveries').update({ invoice_line_id: charge.line.id }).eq('id', delivery.id);
    }
  } catch {
    /* optional */
  }

  // Bed-day charge (at least 1 day)
  try {
    const admitted = new Date(adm.admitted_at);
    const days = Math.max(1, Math.ceil((new Date(deliveredAt) - admitted) / 86400000));
    await chargeByCode('MAT-BED-DAY', {
      patientId: adm.patient_id,
      sourceModule: 'maternity',
      sourceTable: 'maternity_admissions',
      sourceId: adm.id,
      actor,
      req,
      quantity: days,
    });
  } catch {
    /* optional */
  }

  const encounter = await createEncounter({
    patientId: adm.patient_id,
    module: 'maternity',
    staffId: actor.id,
    status: 'done',
    metadata: { delivery_id: delivery.id, baby_patient_id: babyPatient?.id },
    sourceTable: 'deliveries',
    sourceId: delivery.id,
  });
  await supabase.from('deliveries').update({ encounter_id: encounter.id }).eq('id', delivery.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'delivery',
    resourceId: delivery.id,
    patientId: adm.patient_id,
    module: 'maternity',
    after: { delivery, newborn, babyPatient },
    req,
  });

  return {
    delivery: { ...delivery, encounter_id: encounter.id },
    newborn,
    baby_patient: babyPatient,
    pnc_schedule: pncSchedule,
    vaccine_card: vaccineCard,
    charge,
  };
}

export async function listDeliveries({ limit = 50 } = {}) {
  const { data, error } = await supabase
    .from('deliveries')
    .select('*, maternity_admissions(patient_id, bed, pregnancy_id)')
    .order('delivered_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

// =============================================================================
// PNC
// =============================================================================

export async function getPncKpis() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) {
    return {
      mothers: data.pnc_mothers_active || 0,
      due_today: data.pnc_due_today || 0,
      overdue: data.pnc_overdue || 0,
      danger_week: 0,
    };
  }
  return { mothers: 0, due_today: 0, overdue: 0, danger_week: 0 };
}

export async function listPncDue({ includeMissed = true } = {}) {
  const today = todayStr();
  // Prefer upcoming / recent window so the portal loads quickly (avoid N+1 over all history)
  const windowStart = addDays(today, -14);
  let q = supabase
    .from('pnc_schedules')
    .select('*')
    .in('status', includeMissed ? ['booked', 'arrived', 'missed'] : ['booked', 'arrived'])
    .gte('due_date', windowStart)
    .order('due_date', { ascending: true })
    .limit(80);
  const { data, error } = await q;
  if (error) throw error;
  let rows = data || [];

  // Batch-load mothers, babies, deliveries
  const motherIds = [...new Set(rows.map((r) => r.mother_id).filter(Boolean))];
  const babyIds = [...new Set(rows.map((r) => r.baby_patient_id).filter(Boolean))];
  const deliveryIds = [...new Set(rows.map((r) => r.delivery_id).filter(Boolean))];
  const profileIds = [...new Set([...motherIds, ...babyIds])];
  const { data: profiles } = profileIds.length
    ? await supabase
        .from('profiles')
        .select('id, full_name, mrn, date_of_birth, phone, sex')
        .in('id', profileIds)
    : { data: [] };
  const byProfile = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
  const { data: deliveries } = deliveryIds.length
    ? await supabase.from('deliveries').select('*').in('id', deliveryIds)
    : { data: [] };
  const byDelivery = Object.fromEntries((deliveries || []).map((d) => [d.id, d]));

  const enriched = rows.map((row) => {
    let status = row.status;
    if (row.status === 'booked' && row.due_date < today) status = 'missed';
    else if (row.status === 'booked' && row.due_date === today) status = 'booked';
    return {
      ...row,
      status,
      days_late: daysLate(row.due_date, today),
      mother: byProfile[row.mother_id] || null,
      baby: row.baby_patient_id ? byProfile[row.baby_patient_id] || null : null,
      delivery: row.delivery_id ? byDelivery[row.delivery_id] || null : null,
    };
  });

  // Surface today's / week-6 visits first
  enriched.sort((a, b) => {
    const score = (r) => {
      let s = 0;
      if (r.due_date === today) s += 100;
      if (r.visit_code === 'pnc4_week6') s += 40;
      if (r.status === 'booked' || r.status === 'arrived') s += 20;
      if (r.status === 'missed') s -= 10;
      return s;
    };
    return score(b) - score(a) || String(a.due_date || '').localeCompare(String(b.due_date || ''));
  });
  return enriched;
}

export async function savePncVisit(body = {}, actor = {}, req = null) {
  if (!body.mother_id) throw new Error('mother_id is required');
  const visitDate = body.visit_date || todayStr();
  const motherChecklist =
    body.mother_danger_checklist && typeof body.mother_danger_checklist === 'object'
      ? body.mother_danger_checklist
      : {};
  const newbornChecklist =
    body.newborn_danger_checklist && typeof body.newborn_danger_checklist === 'object'
      ? body.newborn_danger_checklist
      : {};
  const danger =
    summarizePncChecklists(motherChecklist, newbornChecklist, body.danger_signs || '') ||
    body.danger_signs ||
    null;
  const urgent =
    Boolean(body.is_urgent) ||
    pncChecklistUrgent(motherChecklist, newbornChecklist) ||
    pncDangerUrgent(danger);

  const payload = {
    mother_id: body.mother_id,
    newborn_id: body.newborn_id || null,
    delivery_id: body.delivery_id || null,
    schedule_id: body.schedule_id || null,
    visit_code: body.visit_code || null,
    visit_no: body.visit_no != null ? parseInt(body.visit_no, 10) : null,
    visit_date: visitDate,
    mother_bp_systolic: body.mother_bp_systolic != null ? parseInt(body.mother_bp_systolic, 10) : null,
    mother_bp_diastolic: body.mother_bp_diastolic != null ? parseInt(body.mother_bp_diastolic, 10) : null,
    mother_temp_c: body.mother_temp_c != null ? Number(body.mother_temp_c) : null,
    bleeding: body.bleeding || null,
    breastfeeding: body.breastfeeding || null,
    mood_screen: Boolean(body.mood_screen),
    fp_counselled: Boolean(body.fp_counselled),
    wound_check: body.wound_check || null,
    baby_weight_kg: body.baby_weight_kg != null ? Number(body.baby_weight_kg) : null,
    baby_temp_c: body.baby_temp_c != null ? Number(body.baby_temp_c) : null,
    cord_status: body.cord_status || null,
    jaundice: body.jaundice || null,
    danger_signs: danger,
    mother_danger_checklist: motherChecklist,
    newborn_danger_checklist: newbornChecklist,
    is_urgent: urgent,
    mother_status: body.mother_status || null,
    baby_status: body.baby_status || null,
    next_visit_date: body.next_visit_date || null,
    notes: body.notes || null,
    created_by: actor.id || null,
  };

  let { data: visit, error } = await supabase.from('pnc_visits').insert(payload).select('*').single();
  if (
    error &&
    /mother_danger_checklist|newborn_danger_checklist|wound_check|column .* does not exist/i.test(
      error.message || ''
    )
  ) {
    const {
      wound_check: _w,
      mother_danger_checklist: _m,
      newborn_danger_checklist: _n,
      ...legacy
    } = payload;
    ({ data: visit, error } = await supabase.from('pnc_visits').insert(legacy).select('*').single());
  }
  if (error) throw error;

  if (body.schedule_id) {
    await supabase
      .from('pnc_schedules')
      .update({
        status: 'completed',
        completed_visit_id: visit.id,
        updated_at: new Date().toISOString(),
      })
      .eq('id', body.schedule_id);
  }

  let appointment = null;
  // Week-6 links FP + immunization; book week-6 if earlier visit
  if (body.visit_code !== 'pnc4_week6' && body.next_visit_date) {
    appointment = await bookAppointment({
      patientId: body.mother_id,
      clinic: 'pnc',
      scheduledAt: `${body.next_visit_date}T09:00:00.000Z`,
      reason: 'PNC follow-up',
      sourceModule: 'pnc',
      actor,
      req,
    });
    await supabase.from('pnc_visits').update({ appointment_id: appointment.id }).eq('id', visit.id);
  }

  // REQ-144 / REQ-20: create real FP follow-up when counselled or week-6
  let fpLink = null;
  let fpEncounter = null;
  const wantFp =
    Boolean(body.fp_counselled) ||
    body.visit_code === 'pnc4_week6' ||
    body.link_fp === true;
  if (wantFp && body.link_fp !== false) {
    try {
      const today = visitDate;
      const { data: existingFp } = await supabase
        .from('fp_encounters')
        .select('id, fp_no, status')
        .eq('patient_id', body.mother_id)
        .eq('provided_at', today)
        .eq('status', 'counselled')
        .limit(1)
        .maybeSingle();
      if (existingFp) {
        fpEncounter = existingFp;
      } else {
        const fpNo = await nextDocumentNo('fp');
        const fpPayload = {
          patient_id: body.mother_id,
          fp_no: fpNo,
          client_type: 'new',
          provided_at: today,
          counseling_notes: `From PNC${body.visit_code ? ` (${body.visit_code})` : ''} visit ${visit.id}`,
          status: 'counselled',
          provided_by: actor.id || null,
          next_visit: null,
        };
        const { data: createdFp, error: fpErr } = await supabase
          .from('fp_encounters')
          .insert(fpPayload)
          .select('*')
          .single();
        if (!fpErr) fpEncounter = createdFp;
      }
      fpLink = {
        portal: 'fp',
        mother_id: body.mother_id,
        counselled: true,
        encounter_id: fpEncounter?.id || null,
        path: `/hms/fp?patient_id=${encodeURIComponent(body.mother_id)}`,
      };
    } catch {
      fpLink = { portal: 'fp', mother_id: body.mother_id, counselled: true };
    }
  }

  // REQ-20: week-6 / link_immunization → ensure baby vaccine card + book 6-week imm visit
  let immLink = null;
  let immAppointment = null;
  const babyId = body.baby_patient_id || body.newborn_patient_id || null;
  const wantImm =
    body.visit_code === 'pnc4_week6' || body.link_immunization === true || Boolean(babyId && body.link_immunization);
  if (wantImm && babyId) {
    try {
      const baby = await patientBrief(babyId);
      const dob = baby?.date_of_birth;
      if (dob) {
        const { data: existingDoses } = await supabase
          .from('immunization_card_doses')
          .select('id')
          .eq('patient_id', babyId)
          .limit(1);
        if (!existingDoses?.length) {
          await createImmunizationCardForChild(babyId, dob, actor, req);
        }
        // Book immunization appointment for doses due around week 6 (age_days ~42)
        immAppointment = await bookAppointment({
          patientId: babyId,
          clinic: 'immunization',
          scheduledAt: `${visitDate}T10:00:00.000Z`,
          reason: 'PNC week-6 vaccines (Penta1/OPV1/etc.)',
          sourceModule: 'pnc',
          actor,
          req,
        });
      }
      immLink = {
        portal: 'immunization',
        patient_id: babyId,
        appointment_id: immAppointment?.id || null,
        path: `/hms/immunization?patient_id=${encodeURIComponent(babyId)}`,
      };
    } catch {
      immLink = { portal: 'immunization', patient_id: babyId };
    }
  } else if (body.visit_code === 'pnc4_week6' || body.link_immunization) {
    immLink = { portal: 'immunization', patient_id: babyId };
  }

  const encounter = await createEncounter({
    patientId: body.mother_id,
    module: 'pnc',
    staffId: actor.id,
    status: 'done',
    metadata: { visit_code: body.visit_code, urgent },
    sourceTable: 'pnc_visits',
    sourceId: visit.id,
  });
  await supabase.from('pnc_visits').update({ encounter_id: encounter.id }).eq('id', visit.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'pnc_visit',
    resourceId: visit.id,
    patientId: body.mother_id,
    module: 'pnc',
    after: visit,
    req,
  });

  return {
    visit: { ...visit, encounter_id: encounter.id, is_urgent: urgent },
    appointment,
    fp_encounter: fpEncounter,
    immunization_appointment: immAppointment,
    links: { fp: fpLink, immunization: immLink },
  };
}

// =============================================================================
// Immunization
// =============================================================================

/**
 * REQ-17: when marking a birth dose given, pull FEFO batch from pharmacy stock.
 * If stock exists → write batch_no (+ deduct). If no stock → explicit UNKNOWN (never silent omit).
 */
async function resolveBirthDoseBatch({ medicineId, cardDoseId, actor, req, manualBatch = null }) {
  if (manualBatch) return { batchNo: String(manualBatch).trim(), stockMovementId: null };
  if (!medicineId) return { batchNo: 'UNKNOWN', stockMovementId: null };
  try {
    const stock = await dispenseFefo({
      medicineId,
      quantity: 1,
      referenceType: 'immunization',
      referenceId: cardDoseId || null,
      actor,
      req,
    });
    return {
      batchNo: stock.allocations?.[0]?.batch_no || 'UNKNOWN',
      stockMovementId: stock.movements?.[0]?.id || null,
    };
  } catch (err) {
    if (err?.code === 'INSUFFICIENT_STOCK' || /Insufficient non-expired stock/i.test(err?.message || '')) {
      return { batchNo: 'UNKNOWN', stockMovementId: null };
    }
    throw err;
  }
}

export async function createImmunizationCardForChild(patientId, dob, actor = {}, req = null, opts = {}) {
  const { data: schedule, error } = await supabase
    .from('immunization_schedule')
    .select('*')
    .eq('is_active', true)
    .order('sort_order');
  if (error) throw error;
  const card = [];
  for (const s of schedule || []) {
    const due = addDays(dob, s.age_days);
    let status = immunizationDoseStatus({ dueDate: due });
    let givenAt = null;
    let batchNo = null;
    let stockMovementId = null;
    // Birth doses optionally marked given at delivery
    const markBcg = s.age_days === 0 && s.vaccine_code === 'BCG' && opts.bcgGiven;
    const markOpv0 = s.age_days === 0 && s.vaccine_code === 'OPV' && s.dose_no === 1 && opts.opv0Given;
    if (markBcg || markOpv0) {
      status = 'given';
      givenAt = dob;
    }
    const { data: dose, error: dErr } = await supabase
      .from('immunization_card_doses')
      .upsert(
        {
          patient_id: patientId,
          schedule_id: s.id,
          vaccine_code: s.vaccine_code,
          dose_no: s.dose_no,
          due_date: due,
          status,
          given_at: givenAt,
          medicine_id: s.medicine_id || null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'patient_id,vaccine_code,dose_no' }
      )
      .select('*')
      .single();
    if (dErr || !dose) continue;

    let finalDose = dose;
    if (markBcg || markOpv0) {
      const resolved = await resolveBirthDoseBatch({
        medicineId: s.medicine_id || dose.medicine_id,
        cardDoseId: dose.id,
        actor,
        req,
        manualBatch: opts.batchNo || null,
      });
      batchNo = resolved.batchNo;
      stockMovementId = resolved.stockMovementId;
      const { data: updated } = await supabase
        .from('immunization_card_doses')
        .update({
          batch_no: batchNo,
          stock_movement_id: stockMovementId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', dose.id)
        .select('*')
        .single();
      if (updated) finalDose = updated;
      else finalDose = { ...dose, batch_no: batchNo, stock_movement_id: stockMovementId };
    }
    card.push({ ...finalDose, vaccine_name: s.vaccine_name });
  }
  return card;
}

export async function getImmKpis() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) {
    return {
      children: data.imm_children || 0,
      due_week: data.imm_due_week || 0,
      overdue: data.imm_overdue || 0,
      given_today: data.imm_given_today || 0,
    };
  }
  return { children: 0, due_week: 0, overdue: 0, given_today: 0 };
}

export async function listImmunizationSchedule() {
  const { data, error } = await supabase
    .from('immunization_schedule')
    .select('*')
    .order('sort_order');
  if (error) throw error;
  return data || [];
}

export async function upsertImmunizationSchedule(body = {}, actor = {}, req = null) {
  const row = {
    vaccine_code: String(body.vaccine_code || '').trim().toUpperCase(),
    vaccine_name: String(body.vaccine_name || body.vaccine_code || '').trim(),
    dose_no: body.dose_no != null ? parseInt(body.dose_no, 10) : 1,
    age_days: body.age_days != null ? parseInt(body.age_days, 10) : 0,
    sort_order: body.sort_order != null ? parseInt(body.sort_order, 10) : 0,
    is_active: body.is_active !== false,
    medicine_id: body.medicine_id || null,
    updated_at: new Date().toISOString(),
  };
  if (!row.vaccine_code) throw new Error('vaccine_code required');
  const { data, error } = await supabase
    .from('immunization_schedule')
    .upsert(row, { onConflict: 'vaccine_code,dose_no' })
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'upsert',
    resourceType: 'immunization_schedule',
    resourceId: data.id,
    module: 'immunization',
    after: data,
    req,
  });
  return data;
}

export async function listVaccineCards({
  status = null,
  overdueOnly = false,
  /** REQ-17: newborn / BCG-OPV0 due queue for midwives. */
  newbornOnly = false,
} = {}) {
  const today = todayStr();
  // Refresh overdue statuses
  await supabase
    .from('immunization_card_doses')
    .update({ status: 'overdue', updated_at: new Date().toISOString() })
    .lt('due_date', today)
    .in('status', ['upcoming', 'due']);

  await supabase
    .from('immunization_card_doses')
    .update({ status: 'due', updated_at: new Date().toISOString() })
    .gte('due_date', today)
    .lte('due_date', addDays(today, 7))
    .eq('status', 'upcoming');

  let q = supabase
    .from('immunization_card_doses')
    .select('*')
    .order('due_date', { ascending: true })
    .limit(200);
  if (newbornOnly) {
    // Birth doses still pending (or overdue) — clear "new births / BCG-OPV0 due" list.
    q = q
      .in('vaccine_code', ['BCG', 'OPV0', 'OPV-0', 'OPV_0'])
      .in('status', ['upcoming', 'due', 'overdue']);
  } else if (overdueOnly) {
    q = q.eq('status', 'overdue');
  } else if (status) {
    q = q.eq('status', status);
  }
  const { data, error } = await q;
  if (error) throw error;
  let rows = data || [];
  // Normalize OPV0 code variants already filtered; keep birth-window children first.
  if (newbornOnly) {
    rows = rows.sort((a, b) => String(a.due_date || '').localeCompare(String(b.due_date || '')));
  }
  const patientIds = [...new Set(rows.map((r) => r.patient_id))];
  const { data: patients } = patientIds.length
    ? await supabase.from('profiles').select('id, full_name, mrn, date_of_birth').in('id', patientIds)
    : { data: [] };
  const byId = Object.fromEntries((patients || []).map((p) => [p.id, p]));

  // REQ-86: attach mother name when child linked via newborns
  let motherByChild = {};
  if (patientIds.length) {
    const { data: newbornLinks } = await supabase
      .from('newborns')
      .select('linked_patient_id, mother_patient_id')
      .in('linked_patient_id', patientIds);
    const motherIds = [...new Set((newbornLinks || []).map((n) => n.mother_patient_id).filter(Boolean))];
    let motherProfiles = {};
    if (motherIds.length) {
      const { data: moms } = await supabase.from('profiles').select('id, full_name, mrn').in('id', motherIds);
      motherProfiles = Object.fromEntries((moms || []).map((m) => [m.id, m]));
    }
    for (const n of newbornLinks || []) {
      if (n.linked_patient_id && n.mother_patient_id && motherProfiles[n.mother_patient_id]) {
        motherByChild[n.linked_patient_id] = motherProfiles[n.mother_patient_id];
      }
    }
  }

  return rows.map((r) => {
    const mother = motherByChild[r.patient_id] || null;
    return {
      ...r,
      patient: byId[r.patient_id] || null,
      mother,
      mother_name: mother?.full_name || null,
      mother_linked: Boolean(mother),
      days_late: r.status === 'overdue' ? daysLate(r.due_date, today) : 0,
      newborn_flag: newbornOnly || ['BCG', 'OPV0', 'OPV-0', 'OPV_0'].includes(r.vaccine_code),
    };
  });
}

export async function getChildVaccineCard(patientId) {
  const { data, error } = await supabase
    .from('immunization_card_doses')
    .select('*')
    .eq('patient_id', patientId)
    .order('due_date');
  if (error) throw error;
  const patient = await patientBrief(patientId);

  // REQ-86: always surface mother name (or clear “not linked”)
  let mother = null;
  const { data: newbornLink } = await supabase
    .from('newborns')
    .select('mother_patient_id, twin_index')
    .eq('linked_patient_id', patientId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (newbornLink?.mother_patient_id) {
    mother = await patientBrief(newbornLink.mother_patient_id);
  }

  return {
    patient,
    doses: data || [],
    mother,
    mother_name: mother?.full_name || null,
    mother_linked: Boolean(mother),
    twin_index: newbornLink?.twin_index ?? null,
  };
}

export async function registerImmChild(body = {}, actor = {}, req = null) {
  let patientId = body.patient_id;
  let patient = null;
  if (!patientId) {
    patient = await registerHmsPatient(
      {
        first_name: body.first_name,
        last_name: body.last_name,
        sex: body.sex || 'unknown',
        date_of_birth: body.date_of_birth,
        phone: body.phone,
        next_of_kin: body.next_of_kin,
        next_of_kin_phone: body.next_of_kin_phone,
        data_consent: true,
        force_duplicate: Boolean(body.force_duplicate),
      },
      actor,
      req
    );
    patientId = patient.id;
  } else {
    patient = await patientBrief(patientId);
  }
  const dob = body.date_of_birth || patient?.date_of_birth;
  if (!dob) throw new Error('date_of_birth required to build vaccine card');
  const card = await createImmunizationCardForChild(patientId, dob, actor, req);
  return { patient, card };
}

export async function recordVaccineDose(body = {}, actor = {}, req = null) {
  if (!body.patient_id) throw new Error('patient_id required');
  if (!body.card_dose_id && !(body.vaccine_code && body.dose_no)) {
    throw new Error('card_dose_id or vaccine_code+dose_no required');
  }

  let cardDose = null;
  if (body.card_dose_id) {
    const { data } = await supabase.from('immunization_card_doses').select('*').eq('id', body.card_dose_id).single();
    cardDose = data;
  } else {
    const { data } = await supabase
      .from('immunization_card_doses')
      .select('*')
      .eq('patient_id', body.patient_id)
      .eq('vaccine_code', body.vaccine_code)
      .eq('dose_no', body.dose_no)
      .maybeSingle();
    cardDose = data;
  }
  if (!cardDose) throw new Error('Vaccine card dose not found');

  const givenAt = body.given_at || todayStr();
  const medicineId = body.medicine_id || cardDose.medicine_id;

  // Resolve vaccine_id for immunization_records
  const { data: vaccine } = await supabase
    .from('vaccines')
    .select('*')
    .eq('code', cardDose.vaccine_code)
    .maybeSingle();

  let stock = null;
  let batchNo = body.batch_no || null;
  if (medicineId && body.deduct_stock !== false) {
    stock = await dispenseFefo({
      medicineId,
      quantity: Number(body.quantity) || 1,
      referenceType: 'immunization',
      referenceId: cardDose.id,
      actor,
      req,
    });
    batchNo = batchNo || stock.allocations?.[0]?.batch_no || null;
  }

  const { data: record, error } = await supabase
    .from('immunization_records')
    .insert({
      patient_id: body.patient_id,
      vaccine_id: vaccine?.id || body.vaccine_id,
      dose_no: cardDose.dose_no,
      given_at: givenAt,
      batch_no: batchNo,
      site: body.site || null,
      notes: body.reaction_notes || body.notes || null,
      given_by: actor.id || null,
      schedule_id: cardDose.schedule_id,
      card_dose_id: cardDose.id,
      medicine_id: medicineId || null,
      stock_movement_id: stock?.movements?.[0]?.id || null,
    })
    .select('*')
    .single();
  if (error) throw error;

  await supabase
    .from('immunization_card_doses')
    .update({
      status: 'given',
      given_at: givenAt,
      batch_no: batchNo,
      site: body.site || null,
      reaction_notes: body.reaction_notes || null,
      record_id: record.id,
      stock_movement_id: stock?.movements?.[0]?.id || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', cardDose.id);

  // Book next due dose appointment
  const { data: nextDoses } = await supabase
    .from('immunization_card_doses')
    .select('*')
    .eq('patient_id', body.patient_id)
    .in('status', ['upcoming', 'due', 'overdue'])
    .order('due_date', { ascending: true })
    .limit(1);

  let appointment = null;
  const next = nextDoses?.[0];
  if (next) {
    appointment = await bookAppointment({
      patientId: body.patient_id,
      clinic: 'immunization',
      scheduledAt: `${next.due_date}T09:00:00.000Z`,
      reason: `${next.vaccine_code} dose ${next.dose_no}`,
      sourceModule: 'immunization',
      actor,
      req,
    });
    await supabase
      .from('immunization_card_doses')
      .update({ appointment_id: appointment.id })
      .eq('id', next.id);
    await supabase.from('immunization_records').update({ appointment_id: appointment.id, next_due: next.due_date }).eq('id', record.id);
  }

  try {
    await chargeByCode('IMM-DOSE', {
      patientId: body.patient_id,
      sourceModule: 'immunization',
      sourceTable: 'immunization_records',
      sourceId: record.id,
      actor,
      req,
    });
  } catch {
    /* optional */
  }

  const encounter = await createEncounter({
    patientId: body.patient_id,
    module: 'immunization',
    staffId: actor.id,
    status: 'done',
    metadata: { vaccine_code: cardDose.vaccine_code, dose_no: cardDose.dose_no },
    sourceTable: 'immunization_records',
    sourceId: record.id,
  });
  await supabase.from('immunization_records').update({ encounter_id: encounter.id }).eq('id', record.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'immunization',
    resourceId: record.id,
    patientId: body.patient_id,
    module: 'immunization',
    after: record,
    metadata: { stock },
    req,
  });

  return { record, stock, appointment, next_dose: next || null };
}

// =============================================================================
// Family planning
// =============================================================================

export async function getFpKpis() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) {
    return {
      clients_today: data.fp_clients_today || 0,
      new_mtd: data.fp_new_mtd || 0,
      continuing_mtd: data.fp_continuing_mtd || 0,
      resupply_overdue: data.fp_resupply_overdue || 0,
    };
  }
  return { clients_today: 0, new_mtd: 0, continuing_mtd: 0, resupply_overdue: 0 };
}

export async function listFpMethods() {
  const { data, error } = await supabase.from('fp_methods').select('*').eq('is_active', true).order('name');
  if (error) throw error;
  return data || [];
}

export async function listFpClients({ overdueOnly = false } = {}) {
  const today = todayStr();
  let q = supabase.from('fp_encounters').select('*').order('provided_at', { ascending: false }).limit(150);
  if (overdueOnly) {
    q = q.lt('next_visit', today).not('next_visit', 'is', null);
  }
  const { data, error } = await q;
  if (error) throw error;
  const rows = data || [];
  // latest per patient
  const seen = new Set();
  const latest = [];
  for (const r of rows) {
    if (seen.has(r.patient_id)) continue;
    seen.add(r.patient_id);
    latest.push(r);
  }
  const patientIds = latest.map((r) => r.patient_id);
  const { data: patients } = patientIds.length
    ? await supabase.from('profiles').select('id, full_name, mrn, date_of_birth, phone').in('id', patientIds)
    : { data: [] };
  const byId = Object.fromEntries((patients || []).map((p) => [p.id, p]));
  return latest.map((r) => ({
    ...r,
    patient: byId[r.patient_id] || null,
    age: ageFromDob(byId[r.patient_id]?.date_of_birth),
    days_late: r.next_visit && r.next_visit < today ? daysLate(r.next_visit, today) : 0,
    chip:
      r.next_visit && r.next_visit < today
        ? 'overdue'
        : r.status === 'counselled'
          ? 'deciding'
          : 'protected',
  }));
}

export async function saveFpEncounter(body = {}, actor = {}, req = null) {
  if (!body.patient_id) throw new Error('patient_id required');

  let method = null;
  if (body.method_id) {
    const { data } = await supabase.from('fp_methods').select('*').eq('id', body.method_id).maybeSingle();
    method = data;
  } else if (body.method_code) {
    const { data } = await supabase
      .from('fp_methods')
      .select('*')
      .eq('code', String(body.method_code).toUpperCase())
      .maybeSingle();
    method = data;
  }

  const providedAt = body.provided_at || todayStr();
  const clientType = body.client_type || 'new';
  const methodCode = method?.code || body.method_code || null;
  const nextVisit =
    body.next_visit ||
    fpResupplyDate(providedAt, methodCode, method?.default_resupply_days ?? null);

  const medicineId = body.medicine_id || method?.medicine_id || null;
  let stock = null;
  if (medicineId && body.quantity && body.deduct_stock !== false) {
    stock = await dispenseFefo({
      medicineId,
      quantity: Number(body.quantity),
      referenceType: 'fp',
      referenceId: null,
      actor,
      req,
    });
  }

  const fpNo = body.fp_no || (await nextDocumentNo('fp'));
  const payload = {
    patient_id: body.patient_id,
    method_id: method?.id || null,
    method_code: methodCode,
    fp_no: fpNo,
    client_type: clientType,
    provided_at: providedAt,
    quantity: body.quantity != null ? Number(body.quantity) : null,
    counseling_notes: body.counseling_notes || null,
    next_visit: nextVisit,
    bp_systolic: body.bp_systolic != null ? parseInt(body.bp_systolic, 10) : null,
    bp_diastolic: body.bp_diastolic != null ? parseInt(body.bp_diastolic, 10) : null,
    weight_kg: body.weight_kg != null ? Number(body.weight_kg) : null,
    side_effects: body.side_effects || null,
    medicine_id: medicineId,
    stock_movement_id: stock?.movements?.[0]?.id || null,
    status: body.status || 'method_given',
    provided_by: actor.id || null,
    pregnancy_check: body.pregnancy_check || null,
  };

  // REQ-73: late return must record pregnancy check when days overdue
  if (body.require_pregnancy_check && !body.pregnancy_check) {
    const err = new Error('Pregnancy check required for late re-supply return');
    err.code = 'PREGNANCY_CHECK_REQUIRED';
    err.status = 400;
    throw err;
  }

  let { data: enc, error } = await supabase.from('fp_encounters').insert(payload).select('*').single();
  if (error && /pregnancy_check|column .* does not exist/i.test(error.message || '')) {
    const { pregnancy_check: _pc, ...withoutPc } = payload;
    ({ data: enc, error } = await supabase.from('fp_encounters').insert(withoutPc).select('*').single());
  }
  if (error) throw error;

  // Patch stock reference id
  if (stock?.movements?.[0]?.id) {
    // movements already written; keep id on encounter
  }

  let appointment = null;
  if (nextVisit) {
    appointment = await bookAppointment({
      patientId: body.patient_id,
      clinic: 'fp',
      scheduledAt: `${nextVisit}T09:00:00.000Z`,
      reason: `FP re-supply (${methodCode || 'method'})`,
      sourceModule: 'fp',
      actor,
      req,
    });
    await supabase.from('fp_encounters').update({ appointment_id: appointment.id }).eq('id', enc.id);
  }

  try {
    await chargeByCode('FP-METHOD', {
      patientId: body.patient_id,
      sourceModule: 'fp',
      sourceTable: 'fp_encounters',
      sourceId: enc.id,
      actor,
      req,
    });
  } catch {
    /* optional */
  }

  const encounter = await createEncounter({
    patientId: body.patient_id,
    module: 'fp',
    staffId: actor.id,
    status: 'done',
    metadata: { method_code: methodCode, client_type: clientType },
    sourceTable: 'fp_encounters',
    sourceId: enc.id,
  });
  await supabase.from('fp_encounters').update({ encounter_id: encounter.id }).eq('id', enc.id);

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'fp_encounter',
    resourceId: enc.id,
    patientId: body.patient_id,
    module: 'fp',
    after: enc,
    metadata: { stock },
    req,
  });

  return {
    encounter: { ...enc, appointment_id: appointment?.id || null, encounter_id: encounter.id },
    appointment,
    stock,
  };
}

export async function getMchHomeCounts() {
  const { data } = await supabase.from('hms_phase3_mch_counts').select('*').maybeSingle();
  if (data) return data;
  return {};
}

/** REQ-142 — ANC expected arrivals (EDD within 14 days) for labour board */
export async function listExpectedArrivals() {
  const today = new Date().toISOString().slice(0, 10);
  const inTwoWeeks = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('anc_pregnancies')
    .select('*, patient:profiles!anc_pregnancies_patient_id_fkey(id, full_name, mrn, phone)')
    .eq('status', 'active')
    .is('referred_to_maternity_at', null)
    .gte('edd', today)
    .lte('edd', inTwoWeeks)
    .order('edd', { ascending: true });
  if (error) {
    const fb = await supabase
      .from('anc_pregnancies')
      .select('*')
      .eq('status', 'active')
      .gte('edd', today)
      .lte('edd', inTwoWeeks);
    if (fb.error) throw fb.error;
    const rows = [];
    for (const r of fb.data || []) {
      rows.push({ ...r, patient: await patientBrief(r.patient_id) });
    }
    return rows;
  }
  return data || [];
}

export async function listMaternityReferralIns({ status = 'expected' } = {}) {
  let q = supabase.from('maternity_referral_ins').select('*').order('created_at', { ascending: false }).limit(50);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) {
    if (/maternity_referral_ins|does not exist/i.test(error.message || '')) return [];
    throw error;
  }
  return data || [];
}

export async function createMaternityReferralIn(body = {}, actor = {}, req = null) {
  if (!body.mother_name) throw new Error('mother_name is required');
  const { data, error } = await supabase
    .from('maternity_referral_ins')
    .insert({
      patient_id: body.patient_id || null,
      mother_name: body.mother_name,
      phone: body.phone || null,
      referring_facility: body.referring_facility || null,
      reason: body.reason || null,
      edd: body.edd || null,
      blood_group: body.blood_group || null,
      notes: body.notes || null,
      status: body.status || 'expected',
      created_by: actor.id || null,
    })
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'maternity_referral_in',
    resourceId: data.id,
    module: 'maternity',
    after: data,
    req,
  });
  return data;
}
