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
