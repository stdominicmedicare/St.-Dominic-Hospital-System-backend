/**
 * Phase 5 Batches C–F — inbox, portal, blood, handoffs, modules.
 */
import crypto from 'crypto';
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';
import { createStaffNotification } from './staffNotificationService.js';

const URGENCY_RANK = { critical: 4, emergency: 3, urgent: 2, routine: 1 };

function missingTable(err) {
  return /does not exist|schema cache|relation/i.test(err?.message || '');
}

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function genActivationCode() {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function genOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function sensitiveTestHold(test = {}) {
  const hay = `${test.code || ''} ${test.name || ''}`.toLowerCase();
  if (/hiv|syphilis|hepatitis|pregnancy|hcg|psa|cancer|malign/.test(hay)) return 'sensitive';
  return null;
}

/** REQ-98/97 — deliver lab order to requesting doctor inbox */
export async function deliverLabOrderToDoctorInbox(orderId, actor = {}, req = null) {
  const { data: order } = await supabase.from('lab_orders').select('*').eq('id', orderId).single();
  if (!order) return null;

  const { data: items } = await supabase
    .from('lab_order_items')
    .select('id, status, test:lab_tests(name, code), result:lab_results(value, is_critical, locked)')
    .eq('order_id', orderId);

  const doctorId = order.ordered_by || actor.id;
  if (!doctorId) return null;

  let maxUrg = 'routine';
  const parts = [];
  for (const it of items || []) {
    const res = Array.isArray(it.result) ? it.result[0] : it.result;
    if (res?.is_critical) maxUrg = 'critical';
    else if (maxUrg === 'routine' && order.priority === 'urgent') maxUrg = 'urgent';
    const tn = it.test?.name || 'Test';
    parts.push(`${tn}: ${res?.value ?? '—'}${res?.is_critical ? ' (CRITICAL)' : ''}`);
  }

  const escalateDue = new Date(Date.now() + (maxUrg === 'critical' ? 30 : 120) * 60 * 1000).toISOString();
  const row = {
    assignee_user_id: doctorId,
    patient_id: order.patient_id,
    kind: 'lab_result',
    urgency: maxUrg,
    title: `Lab results: ${order.request_no || orderId.slice(0, 8)}`,
    body: parts.join('; '),
    resource_type: 'lab_order',
    resource_id: String(orderId),
    status: 'open',
    escalate_due_at: escalateDue,
  };

  const { data, error } = await supabase.from('doctor_inbox_items').insert(row).select('*').single();
  if (error) {
    if (missingTable(error)) return { migration_required: true };
    throw error;
  }

  await createStaffNotification({
    userId: doctorId,
    type: maxUrg === 'critical' ? 'lab_critical_inbox' : 'lab_inbox',
    title: row.title,
    body: row.body,
    resourceType: 'doctor_inbox',
    resourceId: data.id,
    meta: { order_id: orderId, urgency: maxUrg },
  }).catch(() => {});

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'doctor_inbox',
    resourceId: data.id,
    patientId: order.patient_id,
    module: 'lab',
    after: data,
    req,
  });
  return data;
}

/** REQ-107/97 — create patient release rows on lab send */
export async function createPatientLabReleasesForOrder(orderId, actor = {}, req = null) {
  const { data: items } = await supabase
    .from('lab_order_items')
    .select('id, test:lab_tests(name, code), result:lab_results(value, is_critical, locked)')
    .eq('order_id', orderId);
  const { data: order } = await supabase.from('lab_orders').select('patient_id').eq('id', orderId).single();
  if (!order?.patient_id) return [];

  const rows = [];
  for (const it of items || []) {
    const res = Array.isArray(it.result) ? it.result[0] : it.result;
    if (!res?.locked) continue;
    const sens = sensitiveTestHold(it.test || {});
    const critical = Boolean(res.is_critical);
    const hold = critical || sens ? 'held' : 'visible';
    const holdReason = critical ? 'critical' : sens || null;
    const token = crypto.randomBytes(12).toString('hex');
    const row = {
      patient_id: order.patient_id,
      lab_order_id: orderId,
      lab_item_id: it.id,
      test_code: it.test?.code || null,
      test_name: it.test?.name || 'Lab test',
      result_value: res.value,
      is_critical: critical,
      hold_reason: holdReason,
      status: hold,
      patient_visible_at: hold === 'visible' ? new Date().toISOString() : null,
      sms_link_token: token,
    };
    const { data, error } = await supabase.from('patient_lab_releases').insert(row).select('*').single();
    if (!error && data) rows.push(data);
    else if (error && !missingTable(error)) throw error;
  }
  return rows;
}

/** REQ-50 — notify doctor/patient after released lab correction */
export async function notifyClinicalCorrection({
  patientId,
  module,
  resourceType,
  resourceId,
  originalValue,
  newValue,
  changeReason,
  notifyDoctorId,
  actor = {},
  req = null,
}) {
  const row = {
    patient_id: patientId,
    module,
    resource_type: resourceType,
    resource_id: String(resourceId),
    original_value: originalValue,
    new_value: newValue,
    change_reason: changeReason,
    changed_by: actor.id || null,
    notify_doctor_id: notifyDoctorId || null,
    doctor_notified_at: notifyDoctorId ? new Date().toISOString() : null,
    patient_notified_at: new Date().toISOString(),
  };
  const { data, error } = await supabase.from('clinical_correction_notices').insert(row).select('*').single();
  if (error) {
    if (missingTable(error)) return null;
    throw error;
  }
  if (notifyDoctorId) {
    await createStaffNotification({
      userId: notifyDoctorId,
      type: 'lab_correction',
      title: 'Lab result corrected after release',
      body: changeReason,
      resourceType,
      resourceId: String(resourceId),
    }).catch(() => {});
  }
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'clinical_correction',
    resourceId: data.id,
    patientId,
    module,
    metadata: { changeReason },
    req,
  });
  return data;
}

export async function listDoctorInbox(assigneeUserId, { escalate = false } = {}) {
  let q = supabase
    .from('doctor_inbox_items')
    .select('*')
    .eq('assignee_user_id', assigneeUserId)
    .in('status', escalate ? ['open', 'escalated'] : ['open', 'acknowledged', 'escalated'])
    .order('created_at', { ascending: false })
    .limit(100);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return { items: [], migration_required: true };
    throw error;
  }
  const items = (data || []).sort((a, b) => {
    const ua = URGENCY_RANK[a.urgency] || 0;
    const ub = URGENCY_RANK[b.urgency] || 0;
    if (ub !== ua) return ub - ua;
    return new Date(b.created_at) - new Date(a.created_at);
  });
  // REQ-98.2 auto-escalate overdue criticals
  const now = Date.now();
  for (const it of items) {
    if (
      it.status === 'open' &&
      it.urgency === 'critical' &&
      it.escalate_due_at &&
      new Date(it.escalate_due_at).getTime() < now
    ) {
      await supabase
        .from('doctor_inbox_items')
        .update({ status: 'escalated', escalated_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', it.id);
      it.status = 'escalated';
    }
  }
  return { items };
}

export async function acknowledgeDoctorInbox(itemId, body, actor = {}, req = null) {
  const patch = {
    status: 'acknowledged',
    acknowledged_at: new Date().toISOString(),
    acknowledged_by: actor.id,
    follow_up_action: body.follow_up_action || null,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from('doctor_inbox_items')
    .update(patch)
    .eq('id', itemId)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'doctor_inbox',
    resourceId: itemId,
    patientId: data.patient_id,
    module: 'doctors',
    after: patch,
    req,
  });
  return data;
}

/** REQ-151 clock-out handoff */
export async function doctorClockOut({ dutyDoctorUserId, handoffNote }, actor = {}, req = null) {
  const doctorId = actor.id;
  const { data: openItems } = await supabase
    .from('doctor_inbox_items')
    .select('id, urgency')
    .eq('assignee_user_id', doctorId)
    .in('status', ['open', 'escalated']);
  const targetDuty = dutyDoctorUserId || doctorId;
  for (const it of openItems || []) {
    await supabase
      .from('doctor_inbox_items')
      .update({
        assignee_user_id: it.urgency === 'critical' ? targetDuty : dutyDoctorUserId || targetDuty,
        handed_from_user_id: doctorId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', it.id);
  }
  await supabase
    .from('doctor_duty_sessions')
    .update({ on_duty: false, clocked_out_at: new Date().toISOString(), handoff_note: handoffNote || null })
    .eq('doctor_user_id', doctorId)
    .is('clocked_out_at', null);
  const { data: session } = await supabase
    .from('doctor_duty_sessions')
    .insert({
      doctor_user_id: doctorId,
      on_duty: false,
      duty_doctor_user_id: dutyDoctorUserId || null,
      clocked_out_at: new Date().toISOString(),
      handoff_note: handoffNote || null,
    })
    .select('*')
    .single();
  await writeAuditLog({
    actorId: doctorId,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'doctor_duty',
    resourceId: session?.id,
    module: 'doctors',
    metadata: { handed_items: (openItems || []).length, dutyDoctorUserId },
    req,
  });
  return { handed: (openItems || []).length, session };
}

export async function doctorClockIn(actor = {}, req = null) {
  const { data, error } = await supabase
    .from('doctor_duty_sessions')
    .insert({ doctor_user_id: actor.id, on_duty: true })
    .select('*')
    .single();
  if (error && !missingTable(error)) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'doctor_duty',
    resourceId: data?.id,
    module: 'doctors',
    req,
  });
  return data;
}

/** REQ-99 clinical blood request (ANC/Maternity/MCH) */
export async function createClinicalBloodRequest(body, actor = {}, req = null) {
  const patientId = body.patient_id;
  const doctorId = actor.id;
  if (!patientId) throw new Error('patient_id required');
  const row = {
    patient_id: patientId,
    doctor_id: doctorId,
    blood_group_required: body.blood_group_required || 'O+',
    units_required: Number(body.units_required) || 1,
    urgency_level: body.urgency_level || 'routine',
    medical_reason: body.medical_reason || null,
    requesting_department: body.requesting_department || 'clinical',
    sample_status: body.sample_status || 'not_sent',
    request_status: 'pending',
  };
  const { data, error } = await supabase.from('blood_requests').insert(row).select('*').single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'blood_request',
    resourceId: data.id,
    patientId,
    module: body.requesting_department || 'blood',
    after: data,
    req,
  });
  return data;
}

export async function acknowledgeBloodReady(requestId, body, actor = {}, req = null) {
  const readyAt = body.ready_at || new Date().toISOString();
  const { data, error } = await supabase
    .from('blood_requests')
    .update({
      request_status: 'approved',
      ready_at: readyAt,
      ready_ack_note: body.note || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', requestId)
    .select('*')
    .single();
  if (error) throw error;
  if (data.requesting_department) {
    await supabase.from('department_stock_alerts').insert({
      department: data.requesting_department,
      item_kind: 'blood',
      item_key: 'ready',
      item_label: `Blood ready ${data.blood_group_required}`,
      severity: 'info',
      message: `Request ${data.request_number || requestId} ready at ${readyAt}`,
    }).catch(() => {});
  }
  return data;
}

/** REQ-100 issuance at registration */
export async function ensurePortalActivationCode(patientProfileId) {
  const { data: prof } = await supabase
    .from('profiles')
    .select('id, mrn, portal_activation_code')
    .eq('id', patientProfileId)
    .maybeSingle();
  if (!prof) return null;
  if (prof.portal_activation_code) return prof.portal_activation_code;
  const code = genActivationCode();
  await supabase.from('profiles').update({ portal_activation_code: code }).eq('id', patientProfileId);
  return code;
}

export async function activatePortalWithCode({ mrn, activation_code, pin }, profileId = null) {
  if (!mrn || !activation_code) {
    const err = new Error('mrn and activation_code required');
    err.status = 400;
    throw err;
  }
  let q = supabase
    .from('profiles')
    .select('id, mrn, portal_activation_code, role')
    .eq('mrn', String(mrn).trim())
    .maybeSingle();
  const { data: prof, error } = await q;
  if (error) throw error;
  if (!prof) {
    const err = new Error('Patient not found for PT number');
    err.status = 404;
    throw err;
  }
  if (String(prof.portal_activation_code || '').toUpperCase() !== String(activation_code).toUpperCase()) {
    const err = new Error('Activation code does not match');
    err.status = 400;
    throw err;
  }
  const patch = {
    portal_activated_at: new Date().toISOString(),
    portal_consent_at: new Date().toISOString(),
  };
  if (pin) patch.portal_pin_hash = hashPin(pin);
  await supabase.from('profiles').update(patch).eq('id', prof.id);
  return { patient_id: prof.id, activated: true };
}

export async function requestPatientOtp(phone, channel = 'sms') {
  const norm = String(phone || '').replace(/\D/g, '');
  if (norm.length < 9) {
    const err = new Error('Valid phone required');
    err.status = 400;
    throw err;
  }
  const { data: prof } = await supabase
    .from('profiles')
    .select('id, phone')
    .eq('role', 'Patient')
    .or(`phone.eq.${phone},phone.ilike.%${norm.slice(-9)}`)
    .maybeSingle();
  const otp = genOtp();
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await supabase.from('patient_otp_sessions').insert({
    phone,
    patient_id: prof?.id || null,
    otp_code: otp,
    expires_at: expires,
    channel: ['sms', 'ussd', 'sms_link'].includes(channel) ? channel : 'sms',
  });
  return { ok: true, synthetic_otp: otp, expires_at: expires, channel };
}

export async function verifyPatientOtp({ phone, otp_code, device_fingerprint }) {
  const { data: sess } = await supabase
    .from('patient_otp_sessions')
    .select('*')
    .eq('phone', phone)
    .is('consumed_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!sess || sess.otp_code !== String(otp_code)) {
    const err = new Error('Invalid or expired OTP');
    err.status = 401;
    throw err;
  }
  if (new Date(sess.expires_at).getTime() < Date.now()) {
    const err = new Error('OTP expired');
    err.status = 401;
    throw err;
  }
  await supabase.from('patient_otp_sessions').update({ consumed_at: new Date().toISOString() }).eq('id', sess.id);
  if (sess.patient_id && device_fingerprint) {
    const { data: existing } = await supabase
      .from('patient_portal_devices')
      .select('id')
      .eq('patient_id', sess.patient_id)
      .eq('device_fingerprint', device_fingerprint)
      .maybeSingle();
    if (!existing) {
      await supabase.from('patient_portal_devices').insert({
        patient_id: sess.patient_id,
        device_fingerprint: device_fingerprint,
        alert_sent_at: new Date().toISOString(),
      });
    } else {
      await supabase
        .from('patient_portal_devices')
        .update({ last_seen_at: new Date().toISOString() })
        .eq('id', existing.id);
    }
  }
  return { patient_id: sess.patient_id, verified: true };
}

export async function updatePortalPreferences(patientId, prefs) {
  const patch = {};
  if (prefs.hide_hiv != null) patch.portal_hide_hiv = Boolean(prefs.hide_hiv);
  if (prefs.hide_fp != null) patch.portal_hide_fp = Boolean(prefs.hide_fp);
  if (prefs.portal_consent) patch.portal_consent_at = new Date().toISOString();
  if (prefs.pin) patch.portal_pin_hash = hashPin(prefs.pin);
  if (prefs.volunteer_contact_consent) patch.volunteer_contact_consent = prefs.volunteer_contact_consent;
  const { data, error } = await supabase.from('profiles').update(patch).eq('id', patientId).select(
    'id, portal_hide_hiv, portal_hide_fp, portal_consent_at, volunteer_contact_consent'
  ).single();
  if (error) throw error;
  return data;
}

export async function listPatientLabResults(patientId) {
  const { data: prefs } = await supabase
    .from('profiles')
    .select('portal_hide_hiv, portal_hide_fp')
    .eq('id', patientId)
    .maybeSingle();
  let q = supabase
    .from('patient_lab_releases')
    .select('*')
    .eq('patient_id', patientId)
    .in('status', ['visible', 'released'])
    .order('created_at', { ascending: false });
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return (data || []).filter((r) => {
    const hay = `${r.test_code} ${r.test_name}`.toLowerCase();
    if (prefs?.portal_hide_hiv && /hiv/.test(hay)) return false;
    if (prefs?.portal_hide_fp && /fp|family planning|contrace/.test(hay)) return false;
    return true;
  });
}

export async function releasePatientLabResult(releaseId, actor = {}, req = null) {
  const { data, error } = await supabase
    .from('patient_lab_releases')
    .update({
      status: 'released',
      clinician_released_at: new Date().toISOString(),
      clinician_released_by: actor.id,
      patient_visible_at: new Date().toISOString(),
    })
    .eq('id', releaseId)
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'edit',
    resourceType: 'patient_lab_release',
    resourceId: releaseId,
    patientId: data.patient_id,
    module: 'lab',
    req,
  });
  return data;
}

/** REQ-145 */
export async function enqueueHivLinkage({ patientId, sourceModule, sourceId, testResult = 'positive' }, actor = {}) {
  const { data: existing } = await supabase
    .from('hiv_linkage_queue')
    .select('id')
    .eq('patient_id', patientId)
    .eq('status', 'open')
    .maybeSingle();
  if (existing) return existing;
  const { data, error } = await supabase
    .from('hiv_linkage_queue')
    .insert({
      patient_id: patientId,
      source_module: sourceModule,
      source_id: sourceId ? String(sourceId) : null,
      test_result: testResult,
      status: 'open',
      assigned_to: actor.id || null,
    })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

export async function listHivLinkageQueue({ status = 'open' } = {}) {
  const { data, error } = await supabase
    .from('hiv_linkage_queue')
    .select('*')
    .eq('status', status)
    .order('opened_at', { ascending: true });
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

export async function closeHivLinkage(id, body = {}) {
  const patch = {
    status: body.enrolled ? 'enrolled' : 'lost',
    closed_at: new Date().toISOString(),
    enrolled_art_id: body.enrolled_art_id || null,
    notes: body.notes || null,
  };
  const { data, error } = await supabase.from('hiv_linkage_queue').update(patch).eq('id', id).select('*').single();
  if (error) throw error;
  return data;
}

/** REQ-147 */
export async function listAccessLifecycleQueue(status = 'pending') {
  const { data, error } = await supabase
    .from('access_lifecycle_queue')
    .select('*')
    .eq('status', status)
    .order('created_at', { ascending: true });
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

export async function createAccessLifecycleRequest(body, actor = {}) {
  const row = {
    staff_user_id: body.staff_user_id || null,
    request_type: body.request_type,
    full_name: body.full_name || null,
    last_working_day: body.last_working_day || null,
    requested_flag: body.requested_flag || null,
    status: 'pending',
    assigned_to: actor.id || null,
    notes: body.notes || null,
  };
  const { data, error } = await supabase.from('access_lifecycle_queue').insert(row).select('*').single();
  if (error) throw error;
  return data;
}

export async function resolveAccessLifecycle(id, body, actor = {}, req = null) {
  const status = body.approve ? 'approved' : 'rejected';
  const { data: row, error } = await supabase
    .from('access_lifecycle_queue')
    .update({ status, resolved_at: new Date().toISOString(), notes: body.notes || null })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  if (body.approve && row.request_type === 'hiv_access' && row.staff_user_id) {
    await supabase.from('profiles').update({ can_access_hiv: true }).eq('id', row.staff_user_id);
  }
  if (row.request_type === 'leaver' && row.staff_user_id && row.last_working_day) {
    const lwd = new Date(row.last_working_day);
    if (lwd.getTime() <= Date.now()) {
      await supabase.from('profiles').update({ is_active: false }).eq('id', row.staff_user_id);
    }
  }
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'permission_change',
    resourceType: 'access_lifecycle',
    resourceId: id,
    module: 'roles',
    after: row,
    req,
  });
  return row;
}

export async function runLeaverAutoRevoke() {
  const today = new Date().toISOString().slice(0, 10);
  const { data: due } = await supabase
    .from('access_lifecycle_queue')
    .select('*')
    .eq('request_type', 'leaver')
    .eq('status', 'approved')
    .lte('last_working_day', today);
  for (const row of due || []) {
    if (row.staff_user_id) {
      await supabase.from('profiles').update({ is_active: false }).eq('id', row.staff_user_id);
    }
    await supabase
      .from('access_lifecycle_queue')
      .update({ status: 'auto_revoked', resolved_at: new Date().toISOString() })
      .eq('id', row.id);
  }
  return { revoked: (due || []).length };
}

/** REQ-76 back-entry */
export async function createBackEntry(body, actor = {}, req = null) {
  const row = {
    patient_id: body.patient_id,
    module: body.module,
    event_occurred_at: body.event_occurred_at,
    entered_by: actor.id,
    summary: body.summary,
    payload: body.payload || {},
    status: 'pending_sync',
  };
  const { data, error } = await supabase.from('downtime_back_entries').insert(row).select('*').single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'back_entry',
    resourceId: data.id,
    patientId: body.patient_id,
    module: body.module,
    req,
  });
  return data;
}

export async function listBackEntries(status) {
  let q = supabase.from('downtime_back_entries').select('*').order('entered_at', { ascending: false }).limit(100);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

/** REQ-181 handoffs */
export async function createHandoff(body, actor = {}, req = null) {
  const overdue = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const row = {
    sender_user_id: actor.id,
    sender_portal: body.sender_portal,
    receiver_portal: body.receiver_portal,
    receiver_user_id: body.receiver_user_id || null,
    patient_id: body.patient_id || null,
    subject: body.subject,
    body: body.body || null,
    urgency: body.urgency || 'routine',
    status: 'sent',
    overdue_at: body.urgency === 'urgent' ? new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString() : overdue,
    resource_type: body.resource_type || null,
    resource_id: body.resource_id ? String(body.resource_id) : null,
  };
  const { data, error } = await supabase.from('handoff_messages').insert(row).select('*').single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'handoff',
    resourceId: data.id,
    patientId: body.patient_id,
    module: body.receiver_portal,
    after: data,
    req,
  });
  return data;
}

export async function listHandoffs({ portal, direction = 'received', userId }) {
  let q = supabase.from('handoff_messages').select('*').order('created_at', { ascending: false }).limit(100);
  if (direction === 'received') q = q.eq('receiver_portal', portal);
  else q = q.eq('sender_user_id', userId);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return (data || []).map((h) => ({
    ...h,
    overdue: h.overdue_at && new Date(h.overdue_at).getTime() < Date.now() && !['done', 'cancelled'].includes(h.status),
  }));
}

export async function patchHandoff(id, body, actor = {}, req = null) {
  const allowed = ['received', 'accepted', 'returned', 'done', 'cancelled'];
  if (!allowed.includes(body.status)) throw new Error('Invalid handoff status');
  const patch = { status: body.status, updated_at: new Date().toISOString() };
  if (body.status === 'received') patch.received_at = new Date().toISOString();
  if (body.status === 'done') patch.completed_at = new Date().toISOString();
  if (body.status === 'returned') patch.return_reason = body.return_reason || null;
  const { data, error } = await supabase.from('handoff_messages').update(patch).eq('id', id).select('*').single();
  if (error) throw error;
  return data;
}

/** REQ-156/157 patient booking */
export async function patientBookWithPayment(patientId, body, req = null) {
  const payMethod = body.payment_method || 'mobile_money';
  const fee = Number(body.consultation_fee) || 50;
  const row = {
    patient_id: patientId,
    doctor_id: body.doctor_id,
    scheduled_at: new Date(body.scheduled_at).toISOString(),
    notes: body.notes || null,
    clinic: body.clinic || 'opd',
    status: 'confirmed',
    hms_status: 'booked',
    patient_request_type: 'book',
    payment_status: 'paid',
    payment_method: payMethod,
    payment_reference: body.payment_reference || `SIM-${Date.now()}`,
  };
  const { data: appt, error } = await supabase.from('appointments').insert(row).select('*').single();
  if (error) throw error;
  const receipt = {
    patient_id: patientId,
    amount: fee,
    method: payMethod,
    reference: row.payment_reference,
    appointment_id: appt.id,
    synthetic: true,
  };
  await supabase.from('appointments').update({ booking_receipt_id: appt.id }).eq('id', appt.id);
  await writeAuditLog({
    actorId: patientId,
    action: 'create',
    resourceType: 'appointment',
    resourceId: appt.id,
    patientId,
    module: 'appointments',
    metadata: { payment_simulation: true, receipt },
    req,
  });
  return { appointment: appt, receipt, sms_confirmation: `SMS sent: Booking confirmed ${appt.id.slice(0, 8)}` };
}

export async function patientCancelOrReschedule(patientId, appointmentId, body) {
  if (body.action === 'cancel') {
    const { data, error } = await supabase
      .from('appointments')
      .update({
        status: 'cancelled',
        hms_status: 'cancelled',
        patient_request_type: 'cancel',
        notes: body.reason || null,
      })
      .eq('id', appointmentId)
      .eq('patient_id', patientId)
      .select('*')
      .single();
    if (error) throw error;
    return { appointment: data, sms_confirmation: 'SMS: cancellation received' };
  }
  if (body.action === 'reschedule' && body.scheduled_at) {
    const { data, error } = await supabase
      .from('appointments')
      .update({
        scheduled_at: new Date(body.scheduled_at).toISOString(),
        patient_request_type: 'reschedule',
        status: 'pending',
      })
      .eq('id', appointmentId)
      .eq('patient_id', patientId)
      .select('*')
      .single();
    if (error) throw error;
    return { appointment: data, sms_confirmation: 'SMS: reschedule request received' };
  }
  throw new Error('action must be cancel or reschedule');
}

/** REQ-47 */
export async function recordMaternalDeathReview(body, actor = {}, req = null) {
  const row = {
    delivery_id: body.delivery_id || null,
    patient_id: body.patient_id,
    outcome: body.outcome,
    notification_sent_at: new Date().toISOString(),
    review_status: 'pending',
    created_by: actor.id,
  };
  const { data, error } = await supabase.from('maternal_death_reviews').insert(row).select('*').single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'maternal_death_review',
    resourceId: data.id,
    patientId: body.patient_id,
    module: 'maternity',
    req,
  });
  return data;
}

export async function listMaternalDeathReviews() {
  const { data, error } = await supabase
    .from('maternal_death_reviews')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

/** REQ-176 */
export async function listSpecialistClinics() {
  const { data, error } = await supabase.from('specialist_clinics').select('*').eq('active', true).order('name');
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

export async function listSpecialistSessions(date) {
  let q = supabase.from('specialist_sessions').select('*, clinic:specialist_clinics(*)').order('start_time');
  if (date) q = q.eq('session_date', date);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

export async function saveSpecialistConsultation(body, actor = {}) {
  const { data, error } = await supabase
    .from('specialist_consultations')
    .insert({
      session_id: body.session_id,
      patient_id: body.patient_id,
      referral_id: body.referral_id || null,
      chief_complaint: body.chief_complaint || null,
      assessment: body.assessment || null,
      plan: body.plan || null,
      orders_json: body.orders_json || [],
      follow_up_at: body.follow_up_at || null,
      created_by: actor.id,
    })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

/** REQ-184 */
export async function createEmergencyEncounter(body, actor = {}, req = null) {
  const { data, error } = await supabase
    .from('emergency_encounters')
    .insert({
      patient_id: body.patient_id || null,
      unknown_patient_label: body.unknown_patient_label || null,
      triage_category: body.triage_category,
      resuscitation_notes: body.resuscitation_notes || null,
      from_ambulance_id: body.from_ambulance_id || null,
      created_by: actor.id,
    })
    .select('*')
    .single();
  if (error) throw error;
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'create',
    resourceType: 'emergency_encounter',
    resourceId: data.id,
    patientId: body.patient_id,
    module: 'emergency',
    req,
  });
  return data;
}

export async function listEmergencyEncounters(status = 'active') {
  let q = supabase.from('emergency_encounters').select('*').order('triage_at', { ascending: true });
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

/** REQ-186 */
export async function listTheatreCases(date) {
  let q = supabase.from('theatre_cases').select('*').order('case_date', { ascending: false });
  if (date) q = q.eq('case_date', date);
  const { data, error } = await q;
  if (error) {
    if (missingTable(error)) return [];
    throw error;
  }
  return data || [];
}

export async function patchTheatreCase(id, body, actor = {}) {
  const patch = { ...body, updated_at: new Date().toISOString() };
  if (body.status === 'sign_in') patch.who_sign_in_at = new Date().toISOString();
  if (body.status === 'time_out') patch.who_time_out_at = new Date().toISOString();
  if (body.status === 'sign_out') patch.who_sign_out_at = new Date().toISOString();
  const { data, error } = await supabase.from('theatre_cases').update(patch).eq('id', id).select('*').single();
  if (error) throw error;
  return data;
}

export async function createTheatreCase(body, actor = {}) {
  const { data, error } = await supabase
    .from('theatre_cases')
    .insert({
      patient_id: body.patient_id,
      procedure_name: body.procedure_name,
      surgeon_id: body.surgeon_id || actor.id,
      created_by: actor.id,
    })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

/** REQ-199 volunteer visit tracking */
export async function startVolunteerVisit(taskId, body, actor = {}) {
  const patch = {
    visit_started_at: new Date().toISOString(),
    visit_latitude: body.latitude ?? null,
    visit_longitude: body.longitude ?? null,
    pair_required: Boolean(body.pair_required),
    pair_volunteer_name: body.pair_volunteer_name || null,
    status: 'in_progress',
    overdue_alert_at: new Date(Date.now() + (Number(body.expected_minutes) || 90) * 60 * 1000).toISOString(),
  };
  const { data, error } = await supabase.from('volunteer_followup_tasks').update(patch).eq('id', taskId).select('*').single();
  if (error) throw error;
  return data;
}

export async function endVolunteerVisit(taskId, body = {}) {
  const patch = {
    visit_ended_at: new Date().toISOString(),
    status: body.outcome === 'booked' ? 'completed' : 'completed',
    notes: body.notes || null,
  };
  const { data, error } = await supabase.from('volunteer_followup_tasks').update(patch).eq('id', taskId).select('*').single();
  if (error) throw error;
  if (body.appointment_id && body.outcome === 'booked') {
    await supabase.from('appointments').update({ hms_status: 'booked', status: 'confirmed' }).eq('id', body.appointment_id);
  }
  return data;
}

export async function filterVolunteerTasksByConsent(tasks) {
  const out = [];
  for (const t of tasks || []) {
    const { data: appt } = t.appointment_id
      ? await supabase.from('appointments').select('patient_id').eq('id', t.appointment_id).maybeSingle()
      : { data: null };
    const pid = appt?.patient_id;
    if (!pid) {
      out.push(t);
      continue;
    }
    const { data: prof } = await supabase
      .from('profiles')
      .select('volunteer_contact_consent')
      .eq('id', pid)
      .maybeSingle();
    const c = prof?.volunteer_contact_consent;
    if (c && c !== 'none') out.push(t);
  }
  return out;
}