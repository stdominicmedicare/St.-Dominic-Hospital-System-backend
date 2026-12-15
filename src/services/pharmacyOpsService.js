/**
 * Phase 6 pharmacy ops: controlled register, cold-chain, disposal, requisitions (REQ-69).
 */
import { supabase } from '../config/supabase.js';
import { adjustStock } from './stockService.js';
import { writeAuditLog } from './auditService.js';

export async function listControlledRegister({ medicineId = null, limit = 100 } = {}) {
  let q = supabase
    .from('controlled_drug_register')
    .select('*, medicine:medicines(id, name, unit, base_unit)')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (medicineId) q = q.eq('medicine_id', medicineId);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

export async function addControlledEntry({
  medicineId,
  batchId = null,
  movementType,
  quantity,
  balanceAfter = null,
  patientId = null,
  prescriptionId = null,
  witnessName = null,
  reason = null,
  actor = {},
  req = null,
}) {
  if (!medicineId) throw new Error('medicineId required');
  if (!movementType) throw new Error('movementType required');
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty === 0) throw new Error('quantity required');

  const { data, error } = await supabase
    .from('controlled_drug_register')
    .insert({
      medicine_id: medicineId,
      batch_id: batchId,
      movement_type: movementType,
      quantity: qty,
      balance_after: balanceAfter != null ? Number(balanceAfter) : null,
      patient_id: patientId,
      prescription_id: prescriptionId,
      witness_name: witnessName,
      reason,
      recorded_by: actor.id || null,
    })
    .select('*, medicine:medicines(id, name)')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'create',
    resourceType: 'controlled_drug_register',
    resourceId: data.id,
    module: 'pharmacy',
    after: data,
    req,
  });
  return data;
}

export async function listColdChainLogs({ limit = 100 } = {}) {
  const { data, error } = await supabase
    .from('cold_chain_logs')
    .select('*')
    .order('recorded_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export async function addColdChainLog({
  location = 'pharmacy_fridge',
  temperatureC,
  notes = null,
  actor = {},
  req = null,
}) {
  const temp = Number(temperatureC);
  if (!Number.isFinite(temp)) throw new Error('temperatureC required');
  const inRange = temp >= 2 && temp <= 8;
  const { data, error } = await supabase
    .from('cold_chain_logs')
    .insert({
      location,
      temperature_c: temp,
      in_range: inRange,
      notes,
      recorded_by: actor.id || null,
      recorded_at: new Date().toISOString(),
    })
    .select('*')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'create',
    resourceType: 'cold_chain_log',
    resourceId: data.id,
    module: 'pharmacy',
    after: data,
    req,
  });
  return data;
}

export async function listDisposals({ limit = 100 } = {}) {
  const { data, error } = await supabase
    .from('disposal_register')
    .select('*, medicine:medicines(id, name, unit, base_unit)')
    .order('disposed_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

export async function recordDisposal({
  medicineId,
  batchId,
  quantity,
  reason,
  method = 'incinerate',
  witnessedBy = null,
  actor = {},
  req = null,
}) {
  if (!medicineId || !batchId) throw new Error('medicineId and batchId required');
  const qty = Math.abs(Number(quantity));
  if (!qty) throw new Error('quantity required');
  if (!reason) throw new Error('reason required');

  const adj = await adjustStock({
    medicineId,
    batchId,
    quantityDelta: -qty,
    reason: `Disposal: ${reason}`,
    movementType: 'expire',
    actor,
    req,
  });

  const { data, error } = await supabase
    .from('disposal_register')
    .insert({
      medicine_id: medicineId,
      batch_id: batchId,
      quantity: qty,
      reason,
      method,
      witnessed_by: witnessedBy,
      stock_movement_id: adj?.movement?.id || null,
      disposed_by: actor.id || null,
      disposed_at: new Date().toISOString(),
    })
    .select('*, medicine:medicines(id, name)')
    .single();
  if (error) throw error;

  // Also log controlled if flagged
  const { data: med } = await supabase
    .from('medicines')
    .select('is_controlled, stock_quantity')
    .eq('id', medicineId)
    .maybeSingle();
  if (med?.is_controlled) {
    await addControlledEntry({
      medicineId,
      batchId,
      movementType: 'dispose',
      quantity: -qty,
      balanceAfter: med.stock_quantity,
      witnessName: witnessedBy,
      reason,
      actor,
      req,
    }).catch(() => null);
  }

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'create',
    resourceType: 'disposal_register',
    resourceId: data.id,
    module: 'pharmacy',
    after: data,
    req,
  });
  return { disposal: data, adjustment: adj };
}

export async function listRequisitions({ status = null, limit = 100 } = {}) {
  let q = supabase
    .from('stock_requisitions')
    .select('*, medicine:medicines(id, name, stock_quantity, unit, base_unit)')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (status) q = q.eq('status', status);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

export async function createRequisition({
  fromUnit,
  toUnit = 'pharmacy',
  medicineId,
  quantityRequested,
  notes = null,
  actor = {},
  req = null,
}) {
  if (!fromUnit) throw new Error('fromUnit required');
  if (!medicineId) throw new Error('medicineId required');
  const qty = Number(quantityRequested);
  if (!qty || qty <= 0) throw new Error('quantityRequested required');

  const { data, error } = await supabase
    .from('stock_requisitions')
    .insert({
      from_unit: fromUnit,
      to_unit: toUnit,
      medicine_id: medicineId,
      quantity_requested: qty,
      status: 'requested',
      notes,
      requested_by: actor.id || null,
    })
    .select('*, medicine:medicines(id, name)')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'create',
    resourceType: 'stock_requisition',
    resourceId: data.id,
    module: 'pharmacy',
    after: data,
    req,
  });
  return data;
}

export async function updateRequisition({
  id,
  status,
  quantityIssued = null,
  notes = null,
  actor = {},
  req = null,
}) {
  if (!id) throw new Error('id required');
  const allowed = ['requested', 'approved', 'issued', 'rejected', 'cancelled'];
  if (!allowed.includes(status)) throw new Error('invalid status');

  const patch = {
    status,
    updated_at: new Date().toISOString(),
  };
  if (notes != null) patch.notes = notes;
  if (status === 'approved') patch.approved_by = actor.id || null;
  if (status === 'issued') {
    patch.issued_by = actor.id || null;
    if (quantityIssued != null) patch.quantity_issued = Number(quantityIssued);
  }

  const { data, error } = await supabase
    .from('stock_requisitions')
    .update(patch)
    .eq('id', id)
    .select('*, medicine:medicines(id, name)')
    .single();
  if (error) throw error;

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'edit',
    resourceType: 'stock_requisition',
    resourceId: id,
    module: 'pharmacy',
    after: data,
    req,
  });
  return data;
}
