/**
 * Prescription → FEFO dispense → Billing charge.
 */
import { supabase } from '../config/supabase.js';
import { createEncounter } from './encounterService.js';
import { dispenseFefo } from './stockService.js';
import { addChargeLine } from './billingService.js';
import { writeAuditLog } from './auditService.js';
import {
  assertPayBeforeAllowed,
  paymentStatusForSource,
} from './paymentPolicyService.js';
import { evaluatePrescribeProvisionalGate } from './provisionalOrderService.js';
import { requireDualId } from './dualIdService.js';

/**
 * Snapshot allergies / weight / pregnancy / key labs for prescribe safety (REQ-5).
 */
async function loadPrescribeSafetyContext(patientId, opdVisitId = null) {
  const { data: patient } = await supabase
    .from('profiles')
    .select('id, allergies, sex')
    .eq('id', patientId)
    .maybeSingle();

  let weightKg = null;
  const readWeight = (visit) => {
    if (!visit) return null;
    const w = visit.vitals?.weight ?? visit.vitals?.weight_kg;
    return w != null && w !== '' ? Number(w) : null;
  };
  if (opdVisitId) {
    const { data: visit } = await supabase
      .from('opd_visits')
      .select('vitals')
      .eq('id', opdVisitId)
      .maybeSingle();
    weightKg = readWeight(visit);
  }
  if (weightKg == null) {
    const { data: lastVisit } = await supabase
      .from('opd_visits')
      .select('vitals, created_at')
      .eq('patient_id', patientId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    weightKg = readWeight(lastVisit);
  }

  let pregnancyStatus = 'unknown';
  const { data: anc } = await supabase
    .from('anc_pregnancies')
    .select('id, status, edd, created_at')
    .eq('patient_id', patientId)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (anc) {
    pregnancyStatus = anc.edd ? `pregnant (EDD ${String(anc.edd).slice(0, 10)})` : 'pregnant';
  } else if (patient?.sex && String(patient.sex).toLowerCase().startsWith('m')) {
    pregnancyStatus = 'not_applicable';
  } else {
    pregnancyStatus = 'not_pregnant_or_unknown';
  }

  const keyLabs = [];
  const { data: recentOrders } = await supabase
    .from('lab_orders')
    .select(
      'id, request_no, status, created_at, items:lab_order_items(id, status, test:lab_tests(name, code), result:lab_results(value, result_text, result_value))'
    )
    .eq('patient_id', patientId)
    .in('status', ['verified', 'sent', 'completed', 'results_ready'])
    .order('created_at', { ascending: false })
    .limit(3);
  for (const order of recentOrders || []) {
    for (const item of order.items || []) {
      const res = item.result || {};
      const val = res.value ?? res.result_value ?? res.result_text;
      if (val == null || val === '') continue;
      keyLabs.push({
        test: item.test?.name || item.test?.code || 'Lab',
        value: String(val),
        at: order.created_at,
        request_no: order.request_no,
      });
      if (keyLabs.length >= 8) break;
    }
    if (keyLabs.length >= 8) break;
  }

  return {
    allergies: patient?.allergies || null,
    weight_kg: Number.isFinite(weightKg) ? weightKg : null,
    pregnancy_status: pregnancyStatus,
    key_labs: keyLabs,
  };
}

/**
 * Create prescription from OPD Prescribe handoff.
 */
export async function createPrescription({
  patientId,
  items,
  opdVisitId = null,
  notes = null,
  actor = {},
  req = null,
  isProvisional = false,
  waitForResult = false,
  provisionalReason = null,
  dualIdBody = null,
  skipDualId = false,
}) {
  if (!patientId) throw new Error('patientId required');
  if (!Array.isArray(items) || !items.length) throw new Error('items[] required');

  // REQ-84: dual-identifier before prescribe (risky step)
  if (!skipDualId) {
    await requireDualId({
      body: dualIdBody || {},
      patientId,
      action: 'prescribe',
      module: 'opd',
      resourceType: 'prescription',
      actor,
      req,
    });
  }

  // REQ-11: provisional or wait-for-result when malaria labs pending
  const gate = await evaluatePrescribeProvisionalGate({
    patientId,
    items,
    isProvisional: Boolean(isProvisional),
    waitForResult: Boolean(waitForResult),
  });
  if (gate.blocked) {
    const err = new Error(gate.message);
    err.code = gate.code;
    err.status = 400;
    err.open_labs = gate.openMalariaLabs;
    throw err;
  }

  const safety = await loadPrescribeSafetyContext(patientId, opdVisitId);

  const encounter = await createEncounter({
    patientId,
    module: 'pharmacy',
    staffId: actor.id || null,
    status: 'waiting',
    metadata: { opd_visit_id: opdVisitId },
    sourceTable: 'prescriptions',
  });

  const first = items[0];
  const provisional = Boolean(isProvisional) || gate.needsGate;
  const baseRx = {
    patient_id: patientId,
    doctor_id: actor.id || null,
    medication: first.medication_text || first.name || 'Prescription',
    dosage: first.dosage || null,
    frequency: first.frequency || null,
    quantity: first.quantity || 1,
    instructions: notes || first.instructions || null,
    status: 'pending',
    opd_visit_id: opdVisitId || null,
    encounter_id: encounter.id,
    source: 'OPD',
    is_provisional: provisional,
    awaiting_lab_result: false,
    provisional_reason:
      provisionalReason ||
      (provisional ? 'Pending malaria/lab confirmation' : null),
  };
  const withSafety = {
    ...baseRx,
    allergies: safety.allergies,
    weight_kg: safety.weight_kg,
    pregnancy_status: safety.pregnancy_status,
    key_labs: safety.key_labs,
  };
  let { data: rx, error } = await supabase.from('prescriptions').insert(withSafety).select('*').single();
  if (error && /is_provisional|awaiting_lab_result|provisional_reason|column .* does not exist/i.test(error.message)) {
    const { is_provisional, awaiting_lab_result, provisional_reason, ...legacySafe } = withSafety;
    ({ data: rx, error } = await supabase.from('prescriptions').insert(legacySafe).select('*').single());
    if (!error && rx) {
      rx = { ...rx, is_provisional, awaiting_lab_result, provisional_reason, _provisional_persisted: false };
    }
  }
  if (error && /allergies|weight_kg|pregnancy_status|key_labs|column .* does not exist/i.test(error.message)) {
    const { allergies, weight_kg, pregnancy_status, key_labs, is_provisional, awaiting_lab_result, provisional_reason, ...legacy } = withSafety;
    ({ data: rx, error } = await supabase.from('prescriptions').insert({ ...baseRx, ...Object.fromEntries(Object.entries({ is_provisional, awaiting_lab_result, provisional_reason }).filter(([, v]) => v != null)) }).select('*').single());
    if (error && /is_provisional|awaiting_lab_result|provisional_reason|column .* does not exist/i.test(error.message)) {
      ({ data: rx, error } = await supabase.from('prescriptions').insert(baseRx).select('*').single());
    }
    if (!error && rx) {
      rx = { ...rx, allergies, weight_kg, pregnancy_status, key_labs, is_provisional: provisional, awaiting_lab_result: false, _safety_persisted: false };
    }
  }
  if (error) throw error;
  if (rx && rx._safety_persisted !== false) {
    rx = { ...rx, _safety_persisted: true };
  }

  await supabase.from('encounters').update({ source_id: rx.id }).eq('id', encounter.id);

  const rows = items.map((it) => ({
    prescription_id: rx.id,
    medicine_id: it.medicine_id || null,
    medication_text: it.medication_text || it.name || null,
    dosage: it.dosage || null,
    frequency: it.frequency || null,
    quantity: Number(it.quantity) || 1,
    instructions: it.instructions || null,
    status: 'prescribed',
  }));
  const { data: inserted, error: iErr } = await supabase
    .from('prescription_items')
    .insert(rows)
    .select('*');
  if (iErr) throw iErr;

  // REQ-14: charge at prescribe time so Billing can collect before dispense
  const lineIds = [];
  for (const it of inserted || []) {
    let unitPrice = 0;
    let medName = it.medication_text || 'Medicine';
    if (it.medicine_id) {
      const { data: med } = await supabase
        .from('medicines')
        .select('name, selling_price, price_per_unit')
        .eq('id', it.medicine_id)
        .maybeSingle();
      if (med) {
        medName = med.name || medName;
        unitPrice = Number(med.selling_price ?? med.price_per_unit ?? 0) || 0;
      }
    }
    try {
      const { line } = await addChargeLine({
        patientId,
        opdVisitId: opdVisitId || null,
        description: `Drug: ${medName}`,
        quantity: Number(it.quantity) || 1,
        unitPrice,
        sourceModule: 'pharmacy',
        sourceTable: 'prescriptions',
        sourceId: rx.id,
        createdBy: actor.id || null,
        actor,
        req,
      });
      if (line?.id) lineIds.push(line.id);
    } catch {
      /* billing optional if invoice locked — dispense gate will surface */
    }
  }

  if (lineIds.length) {
    const { error: lineErr } = await supabase
      .from('prescriptions')
      .update({ invoice_line_ids: lineIds, updated_at: new Date().toISOString() })
      .eq('id', rx.id);
    if (lineErr && !/invoice_line_ids|column .* does not exist/i.test(lineErr.message)) {
      throw lineErr;
    }
    rx = { ...rx, invoice_line_ids: lineIds };
  }

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'create',
    resourceType: 'prescription',
    resourceId: rx.id,
    patientId,
    module: 'pharmacy',
    after: { ...rx, items: inserted, invoice_line_ids: lineIds },
    req,
  });

  return { ...rx, items: inserted, invoice_line_ids: lineIds };
}

export async function listToDispense() {
  const { data: list, error } = await supabase
    .from('prescriptions')
    .select('*')
    .in('status', ['pending', 'active'])
    .order('created_at', { ascending: true })
    .limit(100);
  if (error) throw error;

  const ids = (list || []).map((r) => r.id);
  if (!ids.length) return [];

  const patientIds = [...new Set((list || []).map((r) => r.patient_id).filter(Boolean))];
  const { data: patients } = await supabase
    .from('profiles')
    .select('id, full_name, mrn, allergies, sex, date_of_birth, phone')
    .in('id', patientIds);
  const patientMap = Object.fromEntries((patients || []).map((p) => [p.id, p]));

  const { data: items } = await supabase
    .from('prescription_items')
    .select('*, medicine:medicines(id, name, stock_quantity, selling_price, price_per_unit, unit)')
    .in('prescription_id', ids);

  const byRx = {};
  for (const it of items || []) {
    if (!byRx[it.prescription_id]) byRx[it.prescription_id] = [];
    byRx[it.prescription_id].push(it);
  }

  const enriched = [];
  for (const r of list || []) {
    const payment = await paymentStatusForSource({
      lineIds: r.invoice_line_ids || [],
      sourceTable: 'prescriptions',
      sourceId: r.id,
    });
    enriched.push({
      ...r,
      patient: patientMap[r.patient_id] || null,
      items: byRx[r.id] || [],
      payment,
    });
  }
  return enriched;
}

/**
 * Dispense one prescription with FEFO + billing charges.
 */
export async function dispensePrescription({
  prescriptionId,
  actor = {},
  req = null,
  partialQuantities = null,
  paymentOverrideReason = null,
  dualIdBody = null,
  skipDualId = false,
}) {
  const { data: rx } = await supabase.from('prescriptions').select('*').eq('id', prescriptionId).single();
  if (!rx) throw new Error('Prescription not found');
  // 'active' = partially dispensed (avoid new prescription_status enum label in same migration txn)
  if (!['pending', 'active'].includes(rx.status)) {
    throw new Error('Prescription is not awaiting dispense');
  }

  // REQ-11: do not dispense prescriptions explicitly waiting for lab result
  if (rx.awaiting_lab_result) {
    const err = new Error('Prescription is awaiting lab result — cannot dispense yet');
    err.code = 'AWAITING_LAB_RESULT';
    err.status = 400;
    throw err;
  }

  // REQ-84: dual-identifier before dispense
  if (!skipDualId) {
    await requireDualId({
      body: dualIdBody || {},
      patientId: rx.patient_id,
      action: 'dispense',
      module: 'pharmacy',
      resourceType: 'prescription',
      resourceId: prescriptionId,
      actor,
      req,
    });
  }

  // REQ-14: pay-before gate (charges should already exist from prescribe)
  await assertPayBeforeAllowed({
    patientId: rx.patient_id,
    lineIds: rx.invoice_line_ids || [],
    sourceTable: 'prescriptions',
    sourceId: rx.id,
    source: rx.source,
    paymentOverrideReason,
    actor,
    req,
    module: 'pharmacy',
    gate: 'pharmacy_dispense',
  });

  const { data: existingLines } = await supabase
    .from('invoice_lines')
    .select('id')
    .eq('source_table', 'prescriptions')
    .eq('source_id', prescriptionId);
  const alreadyCharged = (existingLines || []).length > 0;

  const { data: items } = await supabase
    .from('prescription_items')
    .select('*, medicine:medicines(*)')
    .eq('prescription_id', prescriptionId);
  if (!items?.length) throw new Error('No prescription items');

  const allAllocations = [];
  let anyPartial = false;

  for (const item of items) {
    const already = item.qty_dispensed || 0;
    const ordered = item.quantity || 1;
    const remaining = Math.max(0, ordered - already);
    if (remaining <= 0 || item.status === 'dispensed') continue;

    let medicineId = item.medicine_id;
    if (!medicineId && item.medication_text) {
      const { data: byName } = await supabase
        .from('medicines')
        .select('id, selling_price, price_per_unit, name')
        .ilike('name', `%${item.medication_text}%`)
        .limit(1)
        .maybeSingle();
      if (byName) medicineId = byName.id;
    }
    if (!medicineId) {
      await supabase
        .from('prescription_items')
        .update({ status: 'out_of_stock' })
        .eq('id', item.id);
      anyPartial = true;
      continue;
    }

    const want =
      partialQuantities && partialQuantities[item.id] != null
        ? Number(partialQuantities[item.id])
        : remaining;
    const take = Math.min(want, remaining);
    if (take <= 0) continue;

    let allocations;
    try {
      ({ allocations } = await dispenseFefo({
        medicineId,
        quantity: take,
        referenceType: 'prescription',
        referenceId: prescriptionId,
        actor,
        req,
      }));
    } catch (err) {
      if (err.code === 'INSUFFICIENT_STOCK') {
        await supabase
          .from('prescription_items')
          .update({ status: 'out_of_stock' })
          .eq('id', item.id);
        anyPartial = true;
        continue;
      }
      throw err;
    }

    const newDispensed = already + take;
    const itemStatus = newDispensed >= ordered ? 'dispensed' : 'partial';
    if (itemStatus !== 'dispensed') anyPartial = true;

    await supabase
      .from('prescription_items')
      .update({ qty_dispensed: newDispensed, status: itemStatus, medicine_id: medicineId })
      .eq('id', item.id);

    const { data: med } = await supabase
      .from('medicines')
      .select('name, selling_price, price_per_unit')
      .eq('id', medicineId)
      .single();

    // Charge at prescribe (REQ-14). Only bill here for legacy Rx without pre-charges.
    if (!alreadyCharged) {
      const unitPrice =
        allocations[0]?.selling_price ??
        med?.selling_price ??
        med?.price_per_unit ??
        0;

      await addChargeLine({
        patientId: rx.patient_id,
        opdVisitId: rx.opd_visit_id || null,
        description: `Drug: ${med?.name || item.medication_text || 'Medicine'}`,
        quantity: take,
        unitPrice,
        sourceModule: 'pharmacy',
        sourceTable: 'prescriptions',
        sourceId: prescriptionId,
        createdBy: actor.id || null,
        actor,
        req,
      });
    }

    allAllocations.push({ item_id: item.id, medicine_id: medicineId, allocations });
  }

  const status = anyPartial ? 'active' : 'dispensed';
  await supabase
    .from('prescriptions')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', prescriptionId);

  const { data: disp } = await supabase
    .from('dispense_records')
    .insert({
      prescription_id: prescriptionId,
      dispensed_by: actor.id || null,
      dispensed_at: new Date().toISOString(),
      notes: status === 'active' ? 'Partially dispensed' : 'Dispensed',
      batch_allocations: allAllocations,
    })
    .select('*')
    .single();

  if (rx.encounter_id) {
    await supabase
      .from('encounters')
      .update({
        status: status === 'dispensed' ? 'done' : 'in_progress',
        updated_at: new Date().toISOString(),
      })
      .eq('id', rx.encounter_id);
  }

  await writeAuditLog({
    actorId: actor.id || null,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: 'edit',
    resourceType: 'prescription',
    resourceId: prescriptionId,
    patientId: rx.patient_id,
    module: 'pharmacy',
    after: { status, allocations: allAllocations, dispense_id: disp?.id },
    req,
  });

  return { status, allocations: allAllocations, dispense: disp };
}
