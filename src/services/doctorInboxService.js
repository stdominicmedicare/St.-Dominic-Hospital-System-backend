/**
 * REQ-97/98 — Doctor urgency inbox: lab results, referrals, ICU warnings; ack + escalate.
 * REQ-151 — clock-out handoff of open items to duty doctor.
 */
import { supabase } from '../config/supabase.js';
import { createStaffNotification, listStaffNotifications } from './staffNotificationService.js';
import { writeAuditLog } from './auditService.js';

function urgencyRank(u) {
  const m = { critical: 0, high: 1, medium: 2, low: 3, routine: 4 };
  return m[String(u || 'routine').toLowerCase()] ?? 4;
}

export async function listDoctorInbox({ userId, includeAcked = false } = {}) {
  if (!userId) return [];

  const notes = await listStaffNotifications({
    userId,
    unreadOnly: !includeAcked,
    limit: 100,
  });

  // Also pull recent sent lab orders for this doctor as requester if column exists
  let labItems = [];
  try {
    const { data: labs } = await supabase
      .from('lab_orders')
      .select(
        'id, request_no, status, priority, patient_id, sent_at, ordered_at, acknowledged_at, items:lab_order_items(id, status, test:lab_tests(name), result:lab_results(value, is_critical))'
      )
      .eq('status', 'sent')
      .order('sent_at', { ascending: false })
      .limit(40);
    labItems = (labs || [])
      .filter((o) => includeAcked || !o.acknowledged_at)
      .map((o) => {
        const critical = (o.items || []).some(
          (it) => it.result?.is_critical || it.result?.critical
        );
        return {
          id: `lab:${o.id}`,
          kind: 'lab_result',
          urgency: critical || String(o.priority).toLowerCase() === 'stat' ? 'critical' : 'high',
          title: `Lab ${o.request_no || o.id.slice(0, 8)} sent`,
          body: (o.items || [])
            .map((it) => `${it.test?.name || 'Test'}: ${it.result?.value ?? '—'}`)
            .join('; '),
          patient_id: o.patient_id,
          resource_type: 'lab_order',
          resource_id: o.id,
          created_at: o.sent_at || o.ordered_at,
          acknowledged_at: o.acknowledged_at || null,
        };
      });
  } catch {
    labItems = [];
  }

  const fromNotes = (notes || []).map((n) => ({
    id: `notif:${n.id}`,
    kind: n.type || 'notification',
    urgency: n.meta?.urgency || (n.type === 'icu_ews' ? 'critical' : 'medium'),
    title: n.title,
    body: n.body,
    patient_id: n.patient_id,
    resource_type: n.resource_type,
    resource_id: n.resource_id,
    created_at: n.created_at,
    acknowledged_at: n.read_at,
    notification_id: n.id,
  }));

  let tableItems = [];
  try {
    const { data: rows } = await supabase
      .from('doctor_inbox_items')
      .select('*')
      .eq('assignee_user_id', userId)
      .in('status', includeAcked ? ['open', 'acknowledged', 'escalated', 'closed'] : ['open', 'escalated'])
      .order('created_at', { ascending: false })
      .limit(50);
    tableItems = (rows || []).map((r) => ({
      id: `inbox:${r.id}`,
      inbox_item_id: r.id,
      kind: r.kind,
      urgency: r.urgency,
      title: r.title,
      body: r.body,
      patient_id: r.patient_id,
      resource_type: r.resource_type,
      resource_id: r.resource_id,
      created_at: r.created_at,
      acknowledged_at: r.acknowledged_at,
      status: r.status,
    }));
  } catch {
    tableItems = [];
  }

  const merged = [...fromNotes, ...labItems, ...tableItems];
  merged.sort((a, b) => {
    const ur = urgencyRank(a.urgency) - urgencyRank(b.urgency);
    if (ur !== 0) return ur;
    return new Date(b.created_at || 0) - new Date(a.created_at || 0);
  });
  return merged;
}

export async function acknowledgeInboxItem({
  userId,
  notificationId = null,
  labOrderId = null,
  inboxItemId = null,
  followUpAction = null,
  actor = {},
  req = null,
}) {
  if (inboxItemId) {
    const { data, error } = await supabase
      .from('doctor_inbox_items')
      .update({
        status: 'acknowledged',
        acknowledged_at: new Date().toISOString(),
        acknowledged_by: userId,
        follow_up_action: followUpAction || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', inboxItemId)
      .select('*')
      .single();
    if (error) {
      if (/doctor_inbox_items|does not exist/i.test(error.message || '')) {
        return { kind: 'doctor_inbox', row: { id: inboxItemId }, _persisted: false };
      }
      throw error;
    }
    return { kind: 'doctor_inbox', row: data };
  }
  if (notificationId) {
    const { data, error } = await supabase
      .from('staff_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', notificationId)
      .eq('user_id', userId)
      .select('*')
      .single();
    if (error) throw error;
    return { kind: 'notification', row: data };
  }
  if (labOrderId) {
    const { data, error } = await supabase
      .from('lab_orders')
      .update({
        acknowledged_at: new Date().toISOString(),
        acknowledged_by: userId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', labOrderId)
      .select('*')
      .single();
    if (error) {
      if (/acknowledged_at|column .* does not exist/i.test(error.message || '')) {
        return { kind: 'lab_order', row: { id: labOrderId }, _persisted: false };
      }
      throw error;
    }
    await writeAuditLog({
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'ack_lab_result',
      resourceType: 'lab_order',
      resourceId: labOrderId,
      module: 'doctors',
      req,
    });
    return { kind: 'lab_order', row: data };
  }
  throw new Error('notificationId or labOrderId required');
}

/** Escalate unacknowledged critical results older than threshold minutes. */
export async function escalateUnackedCriticals({ olderThanMinutes = 30, actor = {} } = {}) {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60000).toISOString();
  const { data: orders } = await supabase
    .from('lab_orders')
    .select('id, request_no, patient_id, sent_at, priority, ordered_by')
    .eq('status', 'sent')
    .is('acknowledged_at', null)
    .lt('sent_at', cutoff)
    .limit(50);

  let escalated = 0;
  for (const o of orders || []) {
    const doctors = await supabase
      .from('profiles')
      .select('id')
      .in('role', ['Doctor', 'Administrator', 'Admin'])
      .limit(5);
    for (const d of doctors.data || []) {
      await createStaffNotification({
        userId: d.id,
        type: 'lab_escalate',
        title: `ESCALATION: unacked lab ${o.request_no || o.id.slice(0, 8)}`,
        body: `Critical/sent result unacknowledged > ${olderThanMinutes} min`,
        resourceType: 'lab_order',
        resourceId: o.id,
        patientId: o.patient_id,
        meta: { urgency: 'critical', escalated: true },
      });
    }
    escalated += 1;
  }
  return { escalated, olderThanMinutes };
}

/** REQ-151: hand open inbox items to duty doctor on clock-out */
export async function handoffInboxOnClockOut({
  fromUserId,
  toUserId,
  actor = {},
  req = null,
}) {
  if (!fromUserId || !toUserId) throw new Error('fromUserId and toUserId required');
  const open = await listDoctorInbox({ userId: fromUserId, includeAcked: false });
  let moved = 0;
  for (const item of open) {
    if (item.notification_id) {
      await createStaffNotification({
        userId: toUserId,
        type: item.kind || 'handoff',
        title: `[Handoff] ${item.title}`,
        body: item.body,
        resourceType: item.resource_type,
        resourceId: item.resource_id,
        patientId: item.patient_id,
        meta: { urgency: item.urgency, handed_off_from: fromUserId },
      });
      await supabase
        .from('staff_notifications')
        .update({ read_at: new Date().toISOString() })
        .eq('id', item.notification_id);
      moved += 1;
    } else if (item.kind === 'lab_result' && item.urgency === 'critical') {
      await createStaffNotification({
        userId: toUserId,
        type: 'lab_handoff',
        title: `[Handoff] ${item.title}`,
        body: item.body,
        resourceType: item.resource_type,
        resourceId: item.resource_id,
        patientId: item.patient_id,
        meta: { urgency: 'critical', handed_off_from: fromUserId },
      });
      moved += 1;
    }
  }
  await writeAuditLog({
    actorId: actor.id || fromUserId,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: 'doctor_clockout_handoff',
    resourceType: 'doctor_inbox',
    module: 'doctors',
    after: { fromUserId, toUserId, moved },
    req,
  });
  return { moved, toUserId };
}
