/**
 * REQ-18 — Labour-board blood/drug stock visibility + department-targeted alerts.
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';

/** Key maternity drugs shown on the labour board. */
export const MATERNITY_KEY_DRUGS = [
  { key: 'oxytocin', match: /oxytocin/i, threshold: 10 },
  { key: 'misoprostol', match: /misoprostol/i, threshold: 10 },
  { key: 'magnesium sulfate', match: /magnesium\s*sulfate|mgso4|mgso₄/i, threshold: 5 },
  { key: 'tranexamic acid', match: /tranexamic/i, threshold: 5 },
];

async function listKeyDrugStock() {
  let meds = [];
  try {
    const { data, error } = await supabase
      .from('medicines')
      .select('id, name, stock_quantity, reorder_level, low_stock_threshold, is_active')
      .eq('is_active', true);
    if (error) {
      console.warn('[maternity-stock] medicines query:', error.message);
    } else {
      meds = data || [];
    }
  } catch (e) {
    console.warn('[maternity-stock] medicines query failed:', e.message);
  }

  // Always return the key-drug rows (qty 0 / critical) so the labour board is never blank.
  return MATERNITY_KEY_DRUGS.map((def) => {
    const hits = (meds || []).filter((m) => def.match.test(m.name || ''));
    const qty = hits.reduce((s, m) => s + (Number(m.stock_quantity) || 0), 0);
    const threshold =
      hits.length > 0
        ? Math.min(
            ...hits.map((m) => Number(m.reorder_level ?? m.low_stock_threshold ?? def.threshold) || def.threshold)
          )
        : def.threshold;
    const status = qty <= 0 ? 'critical' : qty <= threshold ? 'low' : 'ok';
    return {
      kind: 'drug',
      key: def.key,
      label: hits[0]?.name || def.key,
      quantity: qty,
      threshold,
      status,
      medicine_ids: hits.map((h) => h.id),
    };
  });
}

async function listBloodStock() {
  let units = [];
  try {
    // Prefer available; fall back without status filter if enum values differ by env
    let res = await supabase
      .from('blood_units')
      .select('id, blood_group, status, expiry_date')
      .eq('status', 'available');
    if (res.error) {
      res = await supabase.from('blood_units').select('id, blood_group, status, expiry_date').limit(200);
    }
    if (res.error) {
      console.warn('[maternity-stock] blood_units query:', res.error.message);
      return [];
    }
    units = (res.data || []).filter((u) => {
      const st = String(u.status || '').toLowerCase();
      return !st || ['available', 'tested', 'ready', 'ok'].includes(st);
    });
  } catch (e) {
    console.warn('[maternity-stock] blood_units failed:', e.message);
    return [];
  }
  const byGroup = {};
  for (const u of units || []) {
    const g = u.blood_group || 'Unknown';
    if (!byGroup[g]) byGroup[g] = { kind: 'blood', key: g, label: `Blood ${g}`, quantity: 0, status: 'ok' };
    byGroup[g].quantity += 1;
  }
  return Object.values(byGroup).map((row) => ({
    ...row,
    threshold: 2,
    status: row.quantity <= 0 ? 'critical' : row.quantity <= 2 ? 'low' : 'ok',
  }));
}

/**
 * Snapshot for maternity labour board: blood + key drugs.
 */
export async function getMaternityStockSnapshot() {
  const [drugs, blood] = await Promise.all([listKeyDrugStock(), listBloodStock()]);
  return {
    drugs,
    blood,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Upsert open alerts for low/critical items into department_stock_alerts for maternity.
 * Idempotent: one open alert per department+item_key.
 */
export async function syncMaternityStockAlerts({ actor = {}, req = null } = {}) {
  const snap = await getMaternityStockSnapshot();
  const items = [...snap.drugs, ...snap.blood].filter((i) => i.status === 'low' || i.status === 'critical');
  const created = [];

  for (const item of items) {
    const severity = item.status === 'critical' ? 'critical' : 'warning';
    const message =
      item.kind === 'blood'
        ? `${item.label}: only ${item.quantity} unit(s) available`
        : `${item.label}: stock ${item.quantity} (threshold ${item.threshold}) — labour board alert`;

    const { data: existing } = await supabase
      .from('department_stock_alerts')
      .select('id')
      .eq('department', 'maternity')
      .eq('item_key', item.key)
      .is('acknowledged_at', null)
      .maybeSingle();

    if (existing?.id) {
      await supabase
        .from('department_stock_alerts')
        .update({
          quantity: item.quantity,
          threshold: item.threshold,
          severity,
          message,
          item_label: item.label,
          item_kind: item.kind,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      continue;
    }

    const { data, error } = await supabase
      .from('department_stock_alerts')
      .insert({
        department: 'maternity',
        item_kind: item.kind,
        item_key: item.key,
        item_label: item.label,
        quantity: item.quantity,
        threshold: item.threshold,
        severity,
        message,
      })
      .select('*')
      .single();
    if (error) {
      if (/department_stock_alerts|schema cache|does not exist/i.test(error.message || '')) {
        created.push({ ...item, message, _persisted: false });
        continue;
      }
      throw error;
    }
    created.push(data);
  }

  // Auto-ack alerts that recovered
  const openKeys = new Set(items.map((i) => i.key));
  const { data: openRows } = await supabase
    .from('department_stock_alerts')
    .select('id, item_key')
    .eq('department', 'maternity')
    .is('acknowledged_at', null);
  for (const row of openRows || []) {
    if (!openKeys.has(row.item_key)) {
      await supabase
        .from('department_stock_alerts')
        .update({
          acknowledged_at: new Date().toISOString(),
          acknowledged_by: actor.id || null,
          message: 'Stock recovered — auto-cleared',
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);
    }
  }

  if (created.length) {
    try {
      await writeAuditLog({
        actorId: actor.id,
        actorEmail: actor.email,
        actorRole: actor.role,
        action: 'stock_alert_sync',
        resourceType: 'department_stock_alerts',
        module: 'maternity',
        after: { created: created.length },
        req,
      });
    } catch {
      /* ignore */
    }
  }

  return { snapshot: snap, alerts_created: created.length };
}

export async function listDepartmentStockAlerts({ department = 'maternity', includeAcked = false } = {}) {
  let q = supabase
    .from('department_stock_alerts')
    .select('*')
    .eq('department', department)
    .order('created_at', { ascending: false })
    .limit(50);
  if (!includeAcked) q = q.is('acknowledged_at', null);
  const { data, error } = await q;
  if (error) {
    if (/department_stock_alerts|schema cache|does not exist/i.test(error.message || '')) {
      return [];
    }
    throw error;
  }
  return data || [];
}

export async function acknowledgeStockAlert(id, actor = {}) {
  const { data, error } = await supabase
    .from('department_stock_alerts')
    .update({
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: actor.id || null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}
