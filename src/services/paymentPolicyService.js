/**
 * REQ-14 — Pay-before policy for OPD cash lab / pharmacy.
 * Confirmation gate on existing Billing invoices (not a payment gateway).
 *
 * Default: block sample collect / dispense until related invoice is
 * paid, waived, insurance_claim, zero-total, or insured on file.
 * Exceptions: emergency/stat, ANC/maternity/PNC source or active ANC,
 * inpatient (maternity labour / ICU), staff override (Admin/Accounts).
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';

export const PAYMENT_REQUIRED_CODE = 'PAYMENT_REQUIRED';

const CLEARED_STATUSES = new Set(['paid', 'waived', 'insurance_claim', 'void']);
const OVERRIDE_ROLES = new Set(['Administrator', 'Admin', 'Accounts']);

function isInsuredScheme(scheme) {
  return Boolean(scheme) && String(scheme).toLowerCase() !== 'none';
}

function normalizeSource(source) {
  return String(source || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

export function canStaffOverridePayment(role) {
  return OVERRIDE_ROLES.has(String(role || ''));
}

/**
 * Resolve invoice rows tied to charge lines (by ids and/or source).
 */
export async function loadRelatedInvoices({ lineIds = [], sourceTable = null, sourceId = null }) {
  const ids = [...new Set((lineIds || []).filter(Boolean))];
  let lines = [];

  if (ids.length) {
    const { data, error } = await supabase
      .from('invoice_lines')
      .select('id, invoice_id, line_total, source_table, source_id')
      .in('id', ids);
    if (error) throw error;
    lines = data || [];
  }

  if (sourceTable && sourceId) {
    const { data, error } = await supabase
      .from('invoice_lines')
      .select('id, invoice_id, line_total, source_table, source_id')
      .eq('source_table', sourceTable)
      .eq('source_id', sourceId);
    if (error) throw error;
    const seen = new Set(lines.map((l) => l.id));
    for (const row of data || []) {
      if (!seen.has(row.id)) lines.push(row);
    }
  }

  const invoiceIds = [...new Set(lines.map((l) => l.invoice_id).filter(Boolean))];
  if (!invoiceIds.length) return { lines, invoices: [] };

  const { data: invoices, error: invErr } = await supabase
    .from('invoices')
    .select('id, invoice_no, status, total, amount_paid, insurance_scheme, insurance_member_no, patient_id')
    .in('id', invoiceIds);
  if (invErr) throw invErr;

  return { lines, invoices: invoices || [] };
}

function invoiceAllowsService(inv) {
  if (!inv) return false;
  if (CLEARED_STATUSES.has(inv.status)) return true;
  if (isInsuredScheme(inv.insurance_scheme)) return true;
  const total = Number(inv.total || 0);
  if (total <= 0.001) return true;
  return false;
}

async function hasActiveAnc(patientId) {
  if (!patientId) return false;
  const { data } = await supabase
    .from('anc_pregnancies')
    .select('id')
    .eq('patient_id', patientId)
    .eq('status', 'active')
    .limit(1)
    .maybeSingle();
  return Boolean(data?.id);
}

async function hasInpatientStay(patientId) {
  if (!patientId) return false;
  const { data: maternity } = await supabase
    .from('maternity_admissions')
    .select('id, status')
    .eq('patient_id', patientId)
    .in('status', ['in_labour', 'admitted', 'active', 'delivered_pending_discharge'])
    .limit(1)
    .maybeSingle();
  if (maternity?.id) return true;

  const { data: icu } = await supabase
    .from('icu_admission_records')
    .select('id')
    .eq('patient_id', patientId)
    .is('discharge_time', null)
    .limit(1)
    .maybeSingle();
  return Boolean(icu?.id);
}

/**
 * Evaluate whether lab collect / pharmacy dispense may proceed.
 * Does not throw — returns { allowed, reason, code, invoices, exception }.
 */
export async function evaluatePayBefore({
  patientId,
  lineIds = [],
  sourceTable = null,
  sourceId = null,
  source = null,
  priority = null,
  paymentOverrideReason = null,
  actor = {},
}) {
  const src = normalizeSource(source);
  const pri = String(priority || '').toLowerCase();

  if (pri === 'stat' || pri === 'urgent' || pri === 'emergency') {
    return {
      allowed: true,
      exception: 'emergency_priority',
      reason: `Allowed: ${pri} priority (emergency exception)`,
      invoices: [],
    };
  }

  if (['ANC', 'MATERNITY', 'PNC', 'LABOUR'].includes(src)) {
    return {
      allowed: true,
      exception: 'anc_maternity_source',
      reason: `Allowed: ${src} source (ANC/maternity exception)`,
      invoices: [],
    };
  }

  if (await hasActiveAnc(patientId)) {
    return {
      allowed: true,
      exception: 'active_anc',
      reason: 'Allowed: active ANC pregnancy (maternity exception)',
      invoices: [],
    };
  }

  if (await hasInpatientStay(patientId)) {
    return {
      allowed: true,
      exception: 'inpatient',
      reason: 'Allowed: inpatient / labour / ICU (pay-after at discharge)',
      invoices: [],
    };
  }

  const overrideReason = String(paymentOverrideReason || '').trim();
  if (overrideReason) {
    if (!canStaffOverridePayment(actor.role)) {
      return {
        allowed: false,
        code: PAYMENT_REQUIRED_CODE,
        reason: 'Payment override requires Admin or Accounts role',
        invoices: [],
      };
    }
    return {
      allowed: true,
      exception: 'staff_override',
      reason: `Staff override: ${overrideReason}`,
      overrideReason,
      invoices: [],
    };
  }

  const { invoices } = await loadRelatedInvoices({ lineIds, sourceTable, sourceId });

  // No charge lines yet → nothing to collect; allow (walk-in free / not billed yet)
  if (!invoices.length) {
    return {
      allowed: true,
      exception: 'no_charges',
      reason: 'Allowed: no billing charges linked',
      invoices: [],
    };
  }

  const blockers = invoices.filter((inv) => !invoiceAllowsService(inv));
  if (!blockers.length) {
    return {
      allowed: true,
      exception: null,
      reason: 'Payment cleared / insured / waived',
      invoices,
    };
  }

  const detail = blockers
    .map((inv) => {
      const due = Math.max(0, Number(inv.total || 0) - Number(inv.amount_paid || 0));
      return `${inv.invoice_no || inv.id} (${inv.status}, due ${due.toFixed(2)})`;
    })
    .join('; ');

  return {
    allowed: false,
    code: PAYMENT_REQUIRED_CODE,
    reason: `Payment required before this step. Unpaid invoice(s): ${detail}. Collect in Billing, mark insurance claim, waive, or use Admin/Accounts override with a reason.`,
    invoices: blockers,
  };
}

/**
 * Throw a PAYMENT_REQUIRED error when the gate fails. Logs staff overrides.
 */
export async function assertPayBeforeAllowed(opts) {
  const result = await evaluatePayBefore(opts);
  if (result.allowed) {
    if (result.exception === 'staff_override') {
      await writeAuditLog({
        actorId: opts.actor?.id || null,
        actorEmail: opts.actor?.email || null,
        actorRole: opts.actor?.role || null,
        action: 'edit',
        resourceType: opts.sourceTable || 'payment_policy',
        resourceId: opts.sourceId || null,
        patientId: opts.patientId || null,
        module: opts.module || 'billing',
        after: {
          payment_override: true,
          reason: result.overrideReason,
          gate: opts.gate || 'pay_before',
        },
        metadata: { exception: 'staff_override' },
        req: opts.req || null,
      });
    }
    return result;
  }

  const err = new Error(result.reason);
  err.code = result.code || PAYMENT_REQUIRED_CODE;
  err.invoices = result.invoices;
  throw err;
}

/**
 * Summarize payment readiness for UI lists.
 */
export async function paymentStatusForSource({ lineIds = [], sourceTable = null, sourceId = null }) {
  const { invoices } = await loadRelatedInvoices({ lineIds, sourceTable, sourceId });
  if (!invoices.length) {
    return { status: 'no_charges', label: 'No charge', invoices: [] };
  }
  if (invoices.every((inv) => invoiceAllowsService(inv))) {
    const insured = invoices.some((inv) => isInsuredScheme(inv.insurance_scheme) || inv.status === 'insurance_claim');
    return {
      status: insured ? 'insured_ok' : 'paid_ok',
      label: insured ? 'Insured / claim OK' : 'Paid',
      invoices,
    };
  }
  return {
    status: 'payment_required',
    label: 'Payment required',
    invoices: invoices.filter((inv) => !invoiceAllowsService(inv)),
  };
}
