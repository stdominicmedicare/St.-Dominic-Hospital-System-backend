/**
 * REQ-84 — Dual-identifier confirmation before risky clinical actions.
 * Requires name + (MRN or DOB) to match the patient record.
 */
import { supabase } from '../config/supabase.js';
import { writeAuditLog } from './auditService.js';

function norm(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normDob(s) {
  const raw = String(s || '').trim();
  if (!raw) return '';
  // Accept YYYY-MM-DD or DD/MM/YYYY
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const m = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (m) {
    const dd = m[1].padStart(2, '0');
    const mm = m[2].padStart(2, '0');
    return `${m[3]}-${mm}-${dd}`;
  }
  return raw;
}

function nameMatches(provided, fullName) {
  const a = norm(provided);
  const b = norm(fullName);
  if (!a || !b) return false;
  if (a === b) return true;
  // Allow "Mensah Ama" vs "Ama Mensah" token set equality
  const ta = a.split(' ').filter(Boolean).sort().join(' ');
  const tb = b.split(' ').filter(Boolean).sort().join(' ');
  return ta === tb;
}

/**
 * @returns {{ ok: true, matched: string[], confirmation: object } | { ok: false, error: string, code: string }}
 */
export async function confirmDualIdentifiers({
  patientId,
  name,
  mrn = null,
  dateOfBirth = null,
  action,
  module,
  resourceType = null,
  resourceId = null,
  actor = {},
  req = null,
}) {
  if (!patientId) {
    return { ok: false, code: 'DUAL_ID_REQUIRED', error: 'patientId is required for dual-ID confirmation' };
  }
  if (!action || !module) {
    return { ok: false, code: 'DUAL_ID_REQUIRED', error: 'action and module are required' };
  }

  const { data: patient, error } = await supabase
    .from('profiles')
    .select('id, full_name, mrn, date_of_birth')
    .eq('id', patientId)
    .maybeSingle();
  if (error) throw error;
  if (!patient) {
    return { ok: false, code: 'DUAL_ID_PATIENT_NOT_FOUND', error: 'Patient not found' };
  }

  const matched = [];
  if (!nameMatches(name, patient.full_name)) {
    return {
      ok: false,
      code: 'DUAL_ID_NAME_MISMATCH',
      error: 'Name does not match the patient record. Confirm the full name.',
    };
  }
  matched.push('name');

  const mrnProvided = mrn != null && String(mrn).trim() !== '';
  const dobProvided = dateOfBirth != null && String(dateOfBirth).trim() !== '';
  if (!mrnProvided && !dobProvided) {
    return {
      ok: false,
      code: 'DUAL_ID_SECOND_REQUIRED',
      error: 'Confirm a second identifier: MRN/PT number or date of birth',
    };
  }

  if (mrnProvided) {
    const expected = norm(patient.mrn);
    const got = norm(mrn);
    if (!expected || expected !== got) {
      return {
        ok: false,
        code: 'DUAL_ID_MRN_MISMATCH',
        error: 'MRN/PT number does not match the patient record',
      };
    }
    matched.push('mrn');
  }

  if (dobProvided) {
    const expected = normDob(patient.date_of_birth);
    const got = normDob(dateOfBirth);
    if (!expected || expected !== got) {
      return {
        ok: false,
        code: 'DUAL_ID_DOB_MISMATCH',
        error: 'Date of birth does not match the patient record',
      };
    }
    matched.push('date_of_birth');
  }

  const row = {
    patient_id: patientId,
    action: String(action),
    module: String(module),
    matched_fields: matched,
    resource_type: resourceType || null,
    resource_id: resourceId ? String(resourceId) : null,
    confirmed_by: actor.id || null,
  };

  let confirmation = null;
  const { data, error: insErr } = await supabase
    .from('dual_id_confirmations')
    .insert(row)
    .select('*')
    .single();
  if (insErr) {
    if (/dual_id_confirmations|schema cache|does not exist/i.test(insErr.message || '')) {
      confirmation = { ...row, id: null, _persisted: false };
    } else {
      throw insErr;
    }
  } else {
    confirmation = data;
  }

  try {
    await writeAuditLog({
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'dual_id_confirm',
      resourceType: resourceType || 'patient',
      resourceId: resourceId || patientId,
      patientId,
      module,
      after: { action, matched, confirmation_id: confirmation?.id },
      req,
    });
  } catch {
    /* audit soft-fail */
  }

  return { ok: true, matched, confirmation };
}

/**
 * Extract dual_id payload from request body (nested or flat).
 */
export function extractDualIdPayload(body = {}) {
  const src = body.dual_id || body.dualId || body;
  return {
    name: src.name ?? src.full_name ?? src.patient_name ?? null,
    mrn: src.mrn ?? src.pt_number ?? src.patient_mrn ?? null,
    dateOfBirth: src.date_of_birth ?? src.dob ?? src.dateOfBirth ?? null,
  };
}

/**
 * Middleware-style helper: require dual_id on body or throw.
 */
export async function requireDualId({
  body,
  patientId,
  action,
  module,
  resourceType = null,
  resourceId = null,
  actor = {},
  req = null,
}) {
  const payload = extractDualIdPayload(body || {});
  // Soft-skip only when explicitly disabled (legacy e2e). UI always sends dual_id.
  if (
    process.env.HMS_REQUIRE_DUAL_ID === '0' &&
    !payload.name &&
    !payload.mrn &&
    !payload.dateOfBirth
  ) {
    return { ok: true, matched: ['env_skip'], confirmation: null };
  }
  if (!payload.name && !payload.mrn && !payload.dateOfBirth) {
    const err = new Error(
      'Dual-identifier confirmation required (name + MRN or DOB). Pass dual_id: { name, mrn?, date_of_birth? }'
    );
    err.code = 'DUAL_ID_REQUIRED';
    err.status = 400;
    throw err;
  }
  const result = await confirmDualIdentifiers({
    patientId,
    name: payload.name,
    mrn: payload.mrn,
    dateOfBirth: payload.dateOfBirth,
    action,
    module,
    resourceType,
    resourceId,
    actor,
    req,
  });
  if (!result.ok) {
    const err = new Error(result.error);
    err.code = result.code;
    err.status = 400;
    throw err;
  }
  return result;
}
