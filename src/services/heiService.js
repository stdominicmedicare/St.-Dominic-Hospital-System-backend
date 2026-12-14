/**
 * REQ-8 — HIV-exposed infant (HEI) enrollment, tests, prophylaxis.
 * Access only via HIV portal (can_access_hiv enforced on routes).
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';
import { bookAppointment } from './appointmentService.js';
import {
  buildHeiTestSchedule,
  buildHeiProphylaxisSchedule,
  maskHivClient,
  isoDate,
  daysBetween,
} from './hivRules.js';

function todayStr() {
  return isoDate(new Date());
}

/**
 * Enroll HEI after live birth when mother is HIV-positive.
 * Soft-fails if tables missing (migration not applied).
 */
export async function enrollHeiFromDelivery({
  babyPatientId,
  motherPatientId,
  deliveryId,
  newbornId,
  dob,
  actor = {},
  req = null,
} = {}) {
  if (!babyPatientId || !motherPatientId) return null;

  const { data: existing } = await supabase
    .from('hei_enrollments')
    .select('id')
    .eq('baby_patient_id', babyPatientId)
    .maybeSingle();
  if (existing?.id) return { enrollment: existing, already: true };

  const { data: enrollment, error } = await supabase
    .from('hei_enrollments')
    .insert({
      baby_patient_id: babyPatientId,
      mother_patient_id: motherPatientId,
      delivery_id: deliveryId || null,
      newborn_id: newbornId || null,
      status: 'active',
      enrolled_at: new Date().toISOString(),
      created_by: actor.id || null,
    })
    .select('*')
    .single();

  if (error) {
    if (/hei_enrollments|schema cache|does not exist/i.test(error.message || '')) {
      return null;
    }
    throw error;
  }

  const birth = dob || todayStr();
  const tests = buildHeiTestSchedule(birth);
  const doses = buildHeiProphylaxisSchedule(birth);

  for (const t of tests) {
    let appointmentId = null;
    try {
      const appt = await bookAppointment({
        patientId: babyPatientId,
        clinic: 'hiv',
        scheduledAt: `${t.due_date}T09:00:00.000Z`,
        reason: t.label,
        sourceModule: 'hei',
        notes: `HEI ${t.test_code}`,
        actor,
        req,
      });
      appointmentId = appt?.id || null;
    } catch {
      /* continue */
    }
    await supabase.from('hei_test_schedule').insert({
      enrollment_id: enrollment.id,
      test_code: t.test_code,
      label: t.label,
      due_date: t.due_date,
      status: appointmentId ? 'booked' : 'due',
      appointment_id: appointmentId,
    });
  }

  for (const d of doses) {
    await supabase.from('hei_prophylaxis_doses').insert({
      enrollment_id: enrollment.id,
      dose_code: d.dose_code,
      label: d.label,
      regimen: d.regimen,
      due_date: d.due_date,
      status: 'due',
    });
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'hei_enrollment',
    resourceId: enrollment.id,
    patientId: babyPatientId,
    module: 'hiv',
    after: enrollment,
    metadata: { mother_patient_id: motherPatientId, delivery_id: deliveryId },
    req,
  });

  return { enrollment, tests: tests.length, doses: doses.length };
}

export async function listHeiEnrollments({ dueOnly = false, showName = false } = {}) {
  const { data, error } = await supabase
    .from('hei_enrollments')
    .select('*')
    .eq('status', 'active')
    .order('enrolled_at', { ascending: false })
    .limit(100);
  if (error) {
    if (/hei_enrollments|schema cache|does not exist/i.test(error.message || '')) return [];
    throw error;
  }
  const list = data || [];
  if (!list.length) return [];

  const ids = list.map((e) => e.id);
  const babyIds = list.map((e) => e.baby_patient_id);
  const motherIds = list.map((e) => e.mother_patient_id);

  const [{ data: tests }, { data: doses }, { data: people }] = await Promise.all([
    supabase.from('hei_test_schedule').select('*').in('enrollment_id', ids),
    supabase.from('hei_prophylaxis_doses').select('*').in('enrollment_id', ids),
    supabase
      .from('profiles')
      .select('id, mrn, full_name, sex, date_of_birth')
      .in('id', [...new Set([...babyIds, ...motherIds])]),
  ]);

  const peopleMap = Object.fromEntries((people || []).map((p) => [p.id, p]));
  const today = todayStr();

  return list
    .map((e) => {
      const eTests = (tests || []).filter((t) => t.enrollment_id === e.id);
      const eDoses = (doses || []).filter((d) => d.enrollment_id === e.id);
      const openTests = eTests.filter((t) => ['due', 'booked', 'missed'].includes(t.status));
      const openDoses = eDoses.filter((d) => ['due', 'missed'].includes(d.status));
      const dueToday =
        openTests.some((t) => t.due_date <= today) || openDoses.some((d) => d.due_date <= today);
      const overdue =
        openTests.some((t) => daysBetween(t.due_date, today) > 0) ||
        openDoses.some((d) => daysBetween(d.due_date, today) > 0);

      if (dueOnly && !dueToday && !overdue) return null;

      const baby = peopleMap[e.baby_patient_id] || null;
      const mother = peopleMap[e.mother_patient_id] || null;
      return maskHivClient(
        {
          ...e,
          baby,
          mother,
          tests: eTests,
          prophylaxis: eDoses,
          due_today: dueToday,
          overdue,
          open_tests: openTests.length,
          open_doses: openDoses.length,
          patient: baby,
          art_no: null,
          display_id: baby?.mrn || e.id.slice(0, 8),
        },
        { showName }
      );
    })
    .filter(Boolean);
}

export async function getHeiEnrollment(id, { showName = false } = {}) {
  const { data: e, error } = await supabase.from('hei_enrollments').select('*').eq('id', id).single();
  if (error || !e) {
    const err = new Error('HEI enrollment not found');
    err.status = 404;
    throw err;
  }
  const [{ data: tests }, { data: doses }, { data: people }] = await Promise.all([
    supabase.from('hei_test_schedule').select('*').eq('enrollment_id', id).order('due_date'),
    supabase.from('hei_prophylaxis_doses').select('*').eq('enrollment_id', id).order('due_date'),
    supabase
      .from('profiles')
      .select('id, mrn, full_name, sex, date_of_birth')
      .in('id', [e.baby_patient_id, e.mother_patient_id]),
  ]);
  const peopleMap = Object.fromEntries((people || []).map((p) => [p.id, p]));
  return maskHivClient(
    {
      ...e,
      baby: peopleMap[e.baby_patient_id] || null,
      mother: peopleMap[e.mother_patient_id] || null,
      tests: tests || [],
      prophylaxis: doses || [],
      patient: peopleMap[e.baby_patient_id] || null,
      display_id: peopleMap[e.baby_patient_id]?.mrn || e.id.slice(0, 8),
    },
    { showName }
  );
}

export async function recordHeiTest(enrollmentId, body = {}, actor = {}, req = null) {
  const testId = body.test_id;
  if (!testId) throw Object.assign(new Error('test_id required'), { status: 400 });
  const result = String(body.result || '').trim();
  if (!result) throw Object.assign(new Error('result required'), { status: 400 });

  const { data, error } = await supabase
    .from('hei_test_schedule')
    .update({
      status: 'done',
      result,
      completed_at: new Date().toISOString(),
      completed_by: actor.id || null,
      notes: body.notes || null,
    })
    .eq('id', testId)
    .eq('enrollment_id', enrollmentId)
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'hei_test_schedule',
    resourceId: testId,
    module: 'hiv',
    after: data,
    metadata: { enrollment_id: enrollmentId },
    req,
  });
  return data;
}

export async function recordHeiProphylaxis(enrollmentId, body = {}, actor = {}, req = null) {
  const doseId = body.dose_id;
  if (!doseId) throw Object.assign(new Error('dose_id required'), { status: 400 });

  const { data, error } = await supabase
    .from('hei_prophylaxis_doses')
    .update({
      status: 'given',
      given_at: body.given_at || new Date().toISOString(),
      given_by: actor.id || null,
      notes: body.notes || null,
      regimen: body.regimen || undefined,
    })
    .eq('id', doseId)
    .eq('enrollment_id', enrollmentId)
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'update',
    resourceType: 'hei_prophylaxis_dose',
    resourceId: doseId,
    module: 'hiv',
    after: data,
    metadata: { enrollment_id: enrollmentId },
    req,
  });
  return data;
}
