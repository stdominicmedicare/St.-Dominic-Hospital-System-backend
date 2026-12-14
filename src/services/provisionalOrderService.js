/**
 * REQ-11 — Provisional diagnosis / Rx when labs (esp. malaria) are still pending.
 */
import { supabase } from '../config/supabase.js';

const MALARIA_DX = /\b(malaria|plasmodium|p\.\s*falciparum|p\.\s*vivax)\b/i;
const ANTIMALARIAL_RX =
  /\b(artemether|lumefantrine|coartem|artesunate|quinine|chloroquine|amodiaquine|act\b|antimalarial)\b/i;
const MALARIA_TEST = /\b(malaria|mp\b|m\.?p\.?|rdt|plasmodium|parasite)\b/i;

export function looksLikeMalariaDiagnosis(text) {
  return MALARIA_DX.test(String(text || ''));
}

export function looksLikeAntimalarial(text) {
  return ANTIMALARIAL_RX.test(String(text || ''));
}

export function looksLikeMalariaTest(nameOrCode) {
  return MALARIA_TEST.test(String(nameOrCode || ''));
}

/**
 * Open (not yet verified/sent) lab orders for a patient, optionally malaria-only.
 */
export async function listOpenLabOrdersForPatient(patientId, { malariaOnly = false } = {}) {
  if (!patientId) return [];
  const { data: orders, error } = await supabase
    .from('lab_orders')
    .select(
      'id, request_no, status, ordered_at, items:lab_order_items(id, status, test:lab_tests(id, name, code))'
    )
    .eq('patient_id', patientId)
    .not('status', 'in', '("verified","sent","completed","cancelled","rejected")')
    .order('ordered_at', { ascending: false })
    .limit(30);
  if (error) {
    // Fallback without nested select
    const fb = await supabase
      .from('lab_orders')
      .select('id, request_no, status, ordered_at')
      .eq('patient_id', patientId)
      .not('status', 'in', '("verified","sent","completed","cancelled","rejected")')
      .limit(30);
    if (fb.error) throw fb.error;
    return malariaOnly ? [] : fb.data || [];
  }

  const open = (orders || []).filter((o) => {
    const st = String(o.status || '').toLowerCase();
    return !['verified', 'sent', 'completed', 'cancelled', 'rejected'].includes(st);
  });

  if (!malariaOnly) return open;

  return open.filter((o) =>
    (o.items || []).some((it) => {
      const t = it.test || {};
      return looksLikeMalariaTest(t.name) || looksLikeMalariaTest(t.code);
    })
  );
}

/**
 * Decide provisional / wait rules for prescribe.
 * @returns {{ needsGate: boolean, openMalariaLabs: array, code?: string, message?: string }}
 */
export async function evaluatePrescribeProvisionalGate({
  patientId,
  items = [],
  isProvisional = false,
  waitForResult = false,
}) {
  const texts = (items || []).map((it) => it.medication_text || it.name || '').join(' ');
  const antimalarial = looksLikeAntimalarial(texts);
  if (!antimalarial) {
    return { needsGate: false, openMalariaLabs: [] };
  }

  const openMalariaLabs = await listOpenLabOrdersForPatient(patientId, { malariaOnly: true });
  if (!openMalariaLabs.length) {
    return { needsGate: false, openMalariaLabs: [] };
  }

  if (waitForResult) {
    return {
      needsGate: true,
      openMalariaLabs,
      blocked: true,
      code: 'WAIT_FOR_LAB_RESULT',
      message:
        'Open malaria lab order(s) pending — wait for the result before prescribing, or mark the prescription provisional.',
    };
  }

  if (!isProvisional) {
    return {
      needsGate: true,
      openMalariaLabs,
      blocked: true,
      code: 'PROVISIONAL_OR_WAIT_REQUIRED',
      message:
        'Malaria lab result still pending. Mark diagnosis/prescription provisional, or wait for the result.',
    };
  }

  return {
    needsGate: true,
    openMalariaLabs,
    blocked: false,
    code: 'PROVISIONAL_OK',
    message: 'Prescription accepted as provisional pending malaria lab result',
  };
}

/**
 * Auto-flag malaria diagnosis as provisional when labs pending.
 */
export async function evaluateDiagnosisProvisional({ patientId, diagnosis, diagnosisProvisional, diagnosisAwaitingLab }) {
  const malariaDx = looksLikeMalariaDiagnosis(diagnosis);
  if (!malariaDx) {
    return {
      diagnosis_provisional: Boolean(diagnosisProvisional),
      diagnosis_awaiting_lab: Boolean(diagnosisAwaitingLab),
      openMalariaLabs: [],
    };
  }
  const openMalariaLabs = await listOpenLabOrdersForPatient(patientId, { malariaOnly: true });
  if (!openMalariaLabs.length) {
    return {
      diagnosis_provisional: Boolean(diagnosisProvisional),
      diagnosis_awaiting_lab: Boolean(diagnosisAwaitingLab),
      openMalariaLabs: [],
    };
  }
  // If clinician chose to wait, keep awaiting flag and force provisional false until result
  if (diagnosisAwaitingLab) {
    return {
      diagnosis_provisional: false,
      diagnosis_awaiting_lab: true,
      openMalariaLabs,
    };
  }
  // Default: require provisional when malaria labs open
  return {
    diagnosis_provisional: true,
    diagnosis_awaiting_lab: false,
    openMalariaLabs,
    auto_provisional: !diagnosisProvisional,
  };
}
