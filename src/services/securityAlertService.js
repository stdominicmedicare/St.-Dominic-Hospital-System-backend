/**
 * REQ-148 — Security alert queue with owner + status (not email-only).
 */
import { supabase } from '../config/supabase.js';

async function upsertAlert({ alertType, title, detail, sourceTable, sourceId }) {
  const { data: existing } = await supabase
    .from('security_alerts')
    .select('*')
    .eq('alert_type', alertType)
    .eq('source_table', sourceTable)
    .eq('source_id', String(sourceId))
    .in('status', ['open', 'acknowledged'])
    .maybeSingle();
  if (existing) return existing;

  const { data, error } = await supabase
    .from('security_alerts')
    .insert({
      alert_type: alertType,
      title,
      detail: detail || null,
      source_table: sourceTable,
      source_id: String(sourceId),
      status: 'open',
    })
    .select('*')
    .single();
  if (error) {
    // Table missing until migration — soft-fail
    if (/relation|does not exist/i.test(error.message)) return null;
    throw error;
  }
  return data;
}

/** Sync locked accounts + failed backups into the queue, then list. */
export async function listSecurityAlerts({ status = null, limit = 100 } = {}) {
  const nowIso = new Date().toISOString();

  const { data: locked } = await supabase
    .from('profiles')
    .select('id, email, full_name, locked_until, failed_login_count')
    .not('locked_until', 'is', null)
    .gte('locked_until', nowIso)
    .limit(50);

  for (const u of locked || []) {
    await upsertAlert({
      alertType: 'locked_account',
      title: `Locked account: ${u.full_name || u.email}`,
      detail: `failed_login_count=${u.failed_login_count || 0}; locked_until=${u.locked_until}`,
      sourceTable: 'profiles',
      sourceId: u.id,
    });
  }

  const { data: failedBackups } = await supabase
    .from('backup_events')
    .select('id, event_type, status, message, started_at')
    .in('status', ['failed', 'error'])
    .order('started_at', { ascending: false })
    .limit(20);

  for (const b of failedBackups || []) {
    await upsertAlert({
      alertType: 'backup_failed',
      title: `Backup failed: ${b.event_type || 'backup'}`,
      detail: b.message || b.status,
      sourceTable: 'backup_events',
      sourceId: b.id,
    });
  }

  let q = supabase
    .from('security_alerts')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (status) q = q.eq('status', status);

  const { data, error } = await q;
  if (error) {
    if (/relation|does not exist/i.test(error.message)) {
      return { alerts: [], migration_required: true };
    }
    throw error;
  }
  return { alerts: data || [], migration_required: false };
}

export async function updateSecurityAlert({ id, status, ownerId = null, ownerName = null, actor = {} }) {
  if (!['open', 'acknowledged', 'resolved'].includes(status)) {
    throw new Error('status must be open | acknowledged | resolved');
  }
  const patch = {
    status,
    updated_at: new Date().toISOString(),
    owner_id: ownerId || actor.id || null,
    owner_name: ownerName || actor.email || null,
  };
  if (status === 'resolved') patch.resolved_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('security_alerts')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}
