/**
 * REQ-35 / REQ-36 — field-level HIV privacy helpers.
 * Gate: can_access_hiv (or Administrator / Admin).
 */
import { normalizeFlags } from '../permissions/hmsRoles.js';

export function canAccessHiv(reqOrProfile, role = null) {
  if (reqOrProfile?.profile || reqOrProfile?.user) {
    const flags = normalizeFlags(reqOrProfile.profile || {});
    const r = reqOrProfile.role || role;
    return (
      Boolean(flags.can_access_hiv) ||
      r === 'Administrator' ||
      r === 'Admin'
    );
  }
  const flags = normalizeFlags(reqOrProfile || {});
  return (
    Boolean(flags.can_access_hiv) ||
    role === 'Administrator' ||
    role === 'Admin'
  );
}

/** Shared Appointments board: never show the word HIV. */
export function appointmentClinicLabel(clinic) {
  const key = String(clinic || '').toLowerCase().trim();
  if (key === 'hiv' || key === 'hts' || key === 'art') return 'Special clinic';
  return clinic || 'opd';
}

/**
 * Mask HIV-clinic appointment rows for viewers without the HIV flag.
 * Keeps MRN; hides name/phone/reminder phone.
 */
export function maskHivAppointmentRow(row, allowed) {
  if (!row || row.clinic !== 'hiv') {
    return {
      ...row,
      clinic_label: appointmentClinicLabel(row?.clinic),
    };
  }
  const base = {
    ...row,
    clinic_label: 'Special clinic',
  };
  if (allowed) return base;
  return {
    ...base,
    reminder_phone: null,
    patient: row.patient
      ? {
          ...row.patient,
          full_name: row.patient.mrn ? `Patient · ${row.patient.mrn}` : 'Name hidden',
          phone: null,
        }
      : row.patient,
  };
}

/** Strip HIV status from pregnancy / ANC payloads. */
export function maskPregnancyHiv(pregnancy, allowed) {
  if (!pregnancy) return pregnancy;
  if (allowed) return { ...pregnancy, hiv_restricted: false };
  return {
    ...pregnancy,
    hiv_status: null,
    hiv_restricted: true,
  };
}

const HIV_LABEL_RE =
  /\b(hiv|hts|art\b|viral\s*load|\bvl\b|cd4|antiretroviral|serology\s*hiv)\b/i;
const HIV_CHARGE_CODE_RE = /^(HIV[-_]|ART[-_]|HTS[-_]|VL[-_]|CD4[-_])/i;

/** REQ-37 — detect HIV-coded lab/billing wording. */
export function isHivSensitiveLabel(text, code = null) {
  if (code && HIV_CHARGE_CODE_RE.test(String(code))) return true;
  return HIV_LABEL_RE.test(String(text || ''));
}

/** Neutral lab test name for viewers without HIV access. */
export function neutralLabTestLabel(name, allowed, code = null) {
  if (allowed || !name) return name;
  if (!isHivSensitiveLabel(name, code)) return name;
  return 'Special clinic laboratory test';
}

/** Neutral billing / charge description for viewers without HIV access. */
export function neutralChargeLabel(descriptionOrName, allowed, code = null) {
  if (allowed || !descriptionOrName) return descriptionOrName;
  if (!isHivSensitiveLabel(descriptionOrName, code)) return descriptionOrName;
  return 'Special clinic charge';
}

/** Apply REQ-37 neutralization to a lab_tests-shaped object. */
export function maskLabTestRow(test, allowed) {
  if (!test || allowed) return test;
  const name = neutralLabTestLabel(test.name, allowed, test.code);
  if (name === test.name) return test;
  return { ...test, name, name_restricted: true };
}

/** Apply REQ-37 neutralization to charge_items / invoice line. */
export function maskChargeRow(row, allowed) {
  if (!row || allowed) return row;
  const code = row.code || row.item_code || null;
  const next = { ...row };
  if (row.name != null) next.name = neutralChargeLabel(row.name, allowed, code);
  if (row.description != null) {
    next.description = neutralChargeLabel(row.description, allowed, code);
  }
  if (next.name !== row.name || next.description !== row.description) {
    next.label_restricted = true;
  }
  return next;
}
