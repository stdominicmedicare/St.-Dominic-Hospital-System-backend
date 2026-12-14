/**
 * REQ-21 — Shared defaulter / tracing definitions.
 *
 * Two staff-facing lists remain (different clinical meaning) but share labels
 * and this documented filter contract:
 *
 * 1) Appointments "Missed / defaulters"
 *    → appointments where hms_status === 'missed'
 *    (any clinic: OPD, ANC, HIV, Imm, FP, etc. after EOD mark-missed)
 *
 * 2) ANC "Missed ANC visit / defaulters"
 *    → active pregnancies (not referred to maternity) whose latest
 *      anc_visits.next_visit_date is before today
 *
 * Call outcomes are recorded on the list the staff uses
 * (appointments.call_outcome* or anc_pregnancies.defaulter_call_*).
 */

export const DEFAULTER_LIST_LABEL = 'Missed / defaulters';

export const CALL_OUTCOMES = [
  { value: 'reached', label: 'Reached' },
  { value: 'no_answer', label: 'No answer' },
  { value: 'wrong_number', label: 'Wrong number' },
  { value: 'rescheduled', label: 'Rescheduled' },
  { value: 'refused', label: 'Refused' },
  { value: 'other', label: 'Other' },
];

/** Appointments defaulter predicate (in-memory / docs). */
export function isAppointmentDefaulter(row) {
  return (row?.hms_status || row?.status) === 'missed';
}

/**
 * ANC next-visit defaulter predicate.
 * @param {{ latest_visit?: { next_visit_date?: string }, referred_to_maternity_at?: string|null, status?: string }} pregnancy
 * @param {string} today YYYY-MM-DD
 */
export function isAncVisitDefaulter(pregnancy, today) {
  if (!pregnancy || pregnancy.status !== 'active') return false;
  if (pregnancy.referred_to_maternity_at) return false;
  const next = pregnancy.latest_visit?.next_visit_date;
  return Boolean(next && next < today);
}

export function normalizeCallOutcome(value) {
  const v = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!v) return null;
  const allowed = new Set(CALL_OUTCOMES.map((o) => o.value));
  if (!allowed.has(v)) {
    throw new Error(`Invalid call_outcome: ${value}`);
  }
  return v;
}
