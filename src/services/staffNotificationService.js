/**
 * In-app staff notifications (REQ-3 lab requester notify, reusable).
 */
import { supabase } from '../config/supabase.js';

export async function createStaffNotification({
  userId,
  type,
  title,
  body = null,
  resourceType = null,
  resourceId = null,
  patientId = null,
  meta = {},
}) {
  if (!userId || !type || !title) return null;
  const { data, error } = await supabase
    .from('staff_notifications')
    .insert({
      user_id: userId,
      type,
      title,
      body,
      resource_type: resourceType,
      resource_id: resourceId,
      patient_id: patientId,
      meta: meta || {},
    })
    .select('*')
    .single();
  if (error) {
    // Table may not exist until migration applied — soft-fail
    if (/staff_notifications|schema cache|does not exist/i.test(error.message || '')) {
      return null;
    }
    throw error;
  }
  return data;
}

export async function listStaffNotifications({ userId, unreadOnly = true, limit = 50 } = {}) {
  if (!userId) return [];
  let q = supabase
    .from('staff_notifications')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(Math.min(Number(limit) || 50, 100));
  if (unreadOnly) q = q.is('read_at', null);
  const { data, error } = await q;
  if (error) {
    if (/staff_notifications|schema cache|does not exist/i.test(error.message || '')) {
      return [];
    }
    throw error;
  }
  return data || [];
}

export async function markNotificationRead(id, userId) {
  const { data, error } = await supabase
    .from('staff_notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', userId)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}
