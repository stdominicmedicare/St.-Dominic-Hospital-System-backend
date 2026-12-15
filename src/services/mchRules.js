/**
 * Pure MCH business rules (testable without DB).
 * Spec: screens 05–09 yellow boxes in St-Dominic-HMS HTML.
 */

/** EDD = LMP + 280 days (40 weeks). */
export function eddFromLmp(lmp) {
  if (!lmp) return null;
  const d = new Date(`${String(lmp).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + 280);
  return d.toISOString().slice(0, 10);
}

/** Gestational age in completed weeks from LMP (or null). */
export function gaWeeksFromLmp(lmp, onDate = new Date()) {
  if (!lmp) return null;
  const start = new Date(`${String(lmp).slice(0, 10)}T00:00:00.000Z`);
  const on = onDate instanceof Date ? onDate : new Date(`${String(onDate).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(on.getTime())) return null;
  const days = Math.floor((on.getTime() - start.getTime()) / 86400000);
  if (days < 0) return 0;
  return Math.floor(days / 7);
}

export function ageFromDob(dob, onDate = new Date()) {
  if (!dob) return null;
  const d = new Date(`${String(dob).slice(0, 10)}T00:00:00.000Z`);
  const on = onDate instanceof Date ? onDate : new Date(`${String(onDate).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(on.getTime())) return null;
  let age = on.getUTCFullYear() - d.getUTCFullYear();
  const m = on.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && on.getUTCDate() < d.getUTCDate())) age -= 1;
  return age;
}

/**
 * HIGH RISK if age <18 or >35, BP ≥140/90, Hb <10, previous C-section, multiple pregnancy.
 */
export function evaluateAncHighRisk({
  age = null,
  bpSystolic = null,
  bpDiastolic = null,
  hb = null,
  previousCs = false,
  multiplePregnancy = false,
  extraReasons = [],
} = {}) {
  const reasons = [];
  if (age != null && age < 18) reasons.push('age < 18');
  if (age != null && age > 35) reasons.push('age > 35');
  if (bpSystolic != null && bpSystolic >= 140) reasons.push('BP ≥140/90');
  else if (bpDiastolic != null && bpDiastolic >= 90) reasons.push('BP ≥140/90');
  if (hb != null && Number(hb) < 10) reasons.push(`Hb ${hb}`);
  if (previousCs) reasons.push('previous C-section');
  if (multiplePregnancy) reasons.push('multiple pregnancy');
  for (const r of extraReasons || []) {
    if (r && !reasons.includes(r)) reasons.push(r);
  }
  return { high_risk: reasons.length > 0, reasons };
}

/** REQ-6: FHR / cervix observation cadence (minutes) — not hard-coded only in JSX. */
export const PARTOGRAPH_FHR_INTERVAL_MIN = Number(process.env.PARTOGRAPH_FHR_INTERVAL_MIN) || 30;

/**
 * Overdue when last observation (or next_check_at) is past threshold.
 */
export function partographOverdue({
  nextCheckAt = null,
  lastRecordedAt = null,
  now = new Date(),
  intervalMin = PARTOGRAPH_FHR_INTERVAL_MIN,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (nextCheckAt) {
    const due = new Date(nextCheckAt).getTime();
    if (!Number.isNaN(due) && nowMs > due) {
      return {
        overdue: true,
        minutes_overdue: Math.round((nowMs - due) / 60000),
        due_at: nextCheckAt,
        interval_min: intervalMin,
      };
    }
    return { overdue: false, minutes_overdue: 0, due_at: nextCheckAt, interval_min: intervalMin };
  }
  if (lastRecordedAt) {
    const last = new Date(lastRecordedAt).getTime();
    const due = last + intervalMin * 60000;
    if (!Number.isNaN(last) && nowMs > due) {
      return {
        overdue: true,
        minutes_overdue: Math.round((nowMs - due) / 60000),
        due_at: new Date(due).toISOString(),
        interval_min: intervalMin,
      };
    }
    return {
      overdue: false,
      minutes_overdue: 0,
      due_at: new Date(due).toISOString(),
      interval_min: intervalMin,
    };
  }
  return { overdue: false, minutes_overdue: 0, due_at: null, interval_min: intervalMin };
}

/** Action-line expected cervix (cm) for chart ReferenceLine series. */
export function partographActionLineCervix(hoursSinceActiveLabour) {
  if (hoursSinceActiveLabour == null || Number.isNaN(Number(hoursSinceActiveLabour))) return null;
  return 4 + Math.max(0, Number(hoursSinceActiveLabour));
}

/**
 * Partograph alert: FHR <110 or >160, or cervix progress crosses action line.
 * Action line (simplified WHO-style): once active labour (≥4 cm), expect ~1 cm/hour.
 * If cervix < 4 + (hours since reaching 4 cm) → crosses action line.
 * When hoursSinceActiveLabour unknown, use hoursInLabour after cervix≥4 as proxy.
 */
export function partographAlert({
  fhr = null,
  cervixCm = null,
  hoursInLabour = null,
  hoursSinceActiveLabour = null,
  bpSystolic = null,
  pulse = null,
} = {}) {
  const alerts = [];
  if (fhr != null && (fhr < 110 || fhr > 160)) alerts.push(`FHR ${fhr} (alert)`);
  if (bpSystolic != null && bpSystolic >= 160) alerts.push(`BP ${bpSystolic} high`);
  if (pulse != null && (pulse < 50 || pulse > 120)) alerts.push(`Pulse ${pulse}`);

  const activeHours =
    hoursSinceActiveLabour != null
      ? Number(hoursSinceActiveLabour)
      : cervixCm != null && cervixCm >= 4 && hoursInLabour != null
        ? Math.max(0, Number(hoursInLabour))
        : null;

  if (cervixCm != null && activeHours != null && cervixCm >= 4) {
    const expectedMin = 4 + activeHours; // 1 cm/hour from 4 cm
    if (cervixCm + 0.5 < expectedMin) {
      alerts.push(`action line (cervix ${cervixCm} < expected ~${expectedMin.toFixed(1)})`);
    }
  }

  if (!alerts.length) return { alert: 'On track', urgent: false, expected_cervix: null };
  return {
    alert: alerts.join('; '),
    urgent: true,
    expected_cervix: activeHours != null ? 4 + activeHours : null,
  };
}

/** Default next ANC visit: +4 weeks, or sooner if high risk (+2 weeks). */
/**
 * Routine ANC default only. High-risk must NOT auto-book via this helper (REQ-1).
 * Pass highRisk for backward-compatible callers — returns null so saveAncVisit can gate.
 */
export function defaultNextAncVisit(fromDate = new Date(), { highRisk = false } = {}) {
  if (highRisk) return null;
  const d = fromDate instanceof Date ? new Date(fromDate) : new Date(`${String(fromDate).slice(0, 10)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 28);
  return d.toISOString().slice(0, 10);
}

/** Max days allowed for high-risk ANC follow-up interval (shorter than routine 28d). */
export const ANC_HIGH_RISK_MAX_INTERVAL_DAYS = 14;

/**
 * REQ-1: high-risk visits require a structured care plan with a shorter interval.
 * @returns {{ intervalDays: number, nextVisitDate: string, actions: string }}
 */
export function resolveHighRiskCarePlan({
  fromDate = new Date(),
  carePlanActions = null,
  carePlanIntervalDays = null,
  nextVisitDate = null,
} = {}) {
  const actions = String(carePlanActions || '').trim();
  if (!actions) {
    const err = new Error(
      'High-risk ANC requires a care plan (actions) and a shorter follow-up interval before booking the next visit'
    );
    err.status = 400;
    err.code = 'CARE_PLAN_REQUIRED';
    throw err;
  }

  let intervalDays =
    carePlanIntervalDays != null && carePlanIntervalDays !== ''
      ? parseInt(carePlanIntervalDays, 10)
      : null;

  if (nextVisitDate && (intervalDays == null || Number.isNaN(intervalDays))) {
    const from = new Date(`${String(fromDate).slice(0, 10)}T00:00:00.000Z`);
    const to = new Date(`${String(nextVisitDate).slice(0, 10)}T00:00:00.000Z`);
    intervalDays = Math.round((to - from) / 86400000);
  }

  if (intervalDays == null || Number.isNaN(intervalDays) || intervalDays < 1) {
    const err = new Error(
      `Care plan interval_days is required (1–${ANC_HIGH_RISK_MAX_INTERVAL_DAYS} days)`
    );
    err.status = 400;
    err.code = 'CARE_PLAN_REQUIRED';
    throw err;
  }

  if (intervalDays > ANC_HIGH_RISK_MAX_INTERVAL_DAYS) {
    const err = new Error(
      `High-risk follow-up must be within ${ANC_HIGH_RISK_MAX_INTERVAL_DAYS} days (got ${intervalDays}) — routine long-interval booking is blocked`
    );
    err.status = 400;
    err.code = 'CARE_PLAN_INTERVAL';
    throw err;
  }

  const base = fromDate instanceof Date ? new Date(fromDate) : new Date(`${String(fromDate).slice(0, 10)}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + intervalDays);
  const computed = base.toISOString().slice(0, 10);
  const next = nextVisitDate ? String(nextVisitDate).slice(0, 10) : computed;

  // If an explicit date is provided, still enforce max interval from visit date
  const fromIso = String(fromDate).slice(0, 10);
  const fromMs = new Date(`${fromIso}T00:00:00.000Z`).getTime();
  const nextMs = new Date(`${next}T00:00:00.000Z`).getTime();
  const span = Math.round((nextMs - fromMs) / 86400000);
  if (span > ANC_HIGH_RISK_MAX_INTERVAL_DAYS || span < 1) {
    const err = new Error(
      `High-risk next visit must be 1–${ANC_HIGH_RISK_MAX_INTERVAL_DAYS} days from this visit`
    );
    err.status = 400;
    err.code = 'CARE_PLAN_INTERVAL';
    throw err;
  }

  return { intervalDays, nextVisitDate: next, actions };
}

/** PNC schedule offsets from delivery date. */
export const PNC_SCHEDULE = [
  { visit_code: 'pnc1_48h', label: 'PNC 1 · Within 48 h', offsetDays: 2 },
  { visit_code: 'pnc2_day3', label: 'PNC 2 · Day 3', offsetDays: 3 },
  { visit_code: 'pnc3_day7_14', label: 'PNC 3 · Day 7–14', offsetDays: 10 },
  { visit_code: 'pnc4_week6', label: 'PNC 4 · Week 6', offsetDays: 42 },
];

export function buildPncScheduleDates(deliveryDate) {
  const base = String(deliveryDate).slice(0, 10);
  const start = new Date(`${base}T00:00:00.000Z`);
  return PNC_SCHEDULE.map((s) => {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + s.offsetDays);
    return { ...s, due_date: d.toISOString().slice(0, 10) };
  });
}

export function addDays(dateStr, days) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

/**
 * Dose status relative to today.
 * Due = within 7 days; Overdue = past due; Given; Upcoming.
 */
export function immunizationDoseStatus({ dueDate, givenAt = null, today = new Date() } = {}) {
  if (givenAt) return 'given';
  if (!dueDate) return 'upcoming';
  const due = String(dueDate).slice(0, 10);
  const t = today instanceof Date ? today.toISOString().slice(0, 10) : String(today).slice(0, 10);
  if (due < t) return 'overdue';
  const dueMs = new Date(`${due}T00:00:00.000Z`).getTime();
  const tMs = new Date(`${t}T00:00:00.000Z`).getTime();
  const days = Math.round((dueMs - tMs) / 86400000);
  if (days <= 7) return 'due';
  return 'upcoming';
}

export function daysLate(dueDate, today = new Date()) {
  if (!dueDate) return 0;
  const due = new Date(`${String(dueDate).slice(0, 10)}T00:00:00.000Z`);
  const t = today instanceof Date ? today : new Date(`${String(today).slice(0, 10)}T00:00:00.000Z`);
  return Math.max(0, Math.floor((t.getTime() - due.getTime()) / 86400000));
}

/** Default FP re-supply interval by method code (days). */
export const FP_RESUPPLY_DAYS = {
  PILL: 28,
  INJ: 90,
  IMPLANT: 1095,
  IUD: 3650,
  CONDOM: 30,
  NATURAL: 90,
  PERM: null,
};

export function fpResupplyDate(fromDate, methodCode, overrideDays = null) {
  const days = overrideDays != null ? overrideDays : FP_RESUPPLY_DAYS[methodCode];
  if (days == null) return null;
  return addDays(fromDate || new Date().toISOString().slice(0, 10), days);
}

export function pncDangerUrgent(dangerSigns) {
  if (!dangerSigns) return false;
  const t = String(dangerSigns).toLowerCase();
  return /bleed|fever|seiz|convuls|breath|unconscious|cord|jaundice|refus/.test(t);
}

/** REQ-59: structured mother / newborn danger checklists → urgency. */
export const PNC_MOTHER_DANGER_KEYS = [
  { key: 'heavy_bleeding', label: 'Heavy bleeding', urgent: true },
  { key: 'fever', label: 'Fever', urgent: true },
  { key: 'severe_headache', label: 'Severe headache / visual disturbance', urgent: true },
  { key: 'seizure', label: 'Seizure / convulsions', urgent: true },
  { key: 'foul_discharge', label: 'Foul-smelling discharge', urgent: true },
  { key: 'breast_pain', label: 'Breast pain / mastitis', urgent: false },
  { key: 'wound_infection', label: 'Wound infection', urgent: true },
  { key: 'mood_crisis', label: 'Severe mood crisis / suicidal thoughts', urgent: true },
];

export const PNC_NEWBORN_DANGER_KEYS = [
  { key: 'poor_feeding', label: 'Poor / refused feeding', urgent: true },
  { key: 'fever_or_cold', label: 'Fever or feels cold', urgent: true },
  { key: 'fast_breathing', label: 'Fast / difficult breathing', urgent: true },
  { key: 'convulsions', label: 'Convulsions', urgent: true },
  { key: 'jaundice', label: 'Jaundice (yellow eyes/skin)', urgent: true },
  { key: 'cord_infection', label: 'Cord redness / pus', urgent: true },
  { key: 'lethargy', label: 'Lethargy / unconscious', urgent: true },
  { key: 'diarrhoea', label: 'Diarrhoea / vomiting', urgent: false },
];

export function pncChecklistUrgent(motherChecklist = {}, newbornChecklist = {}) {
  const motherHit = PNC_MOTHER_DANGER_KEYS.some((k) => k.urgent && motherChecklist?.[k.key]);
  const babyHit = PNC_NEWBORN_DANGER_KEYS.some((k) => k.urgent && newbornChecklist?.[k.key]);
  return motherHit || babyHit;
}

export function summarizePncChecklists(motherChecklist = {}, newbornChecklist = {}, extraNotes = '') {
  const mother = PNC_MOTHER_DANGER_KEYS.filter((k) => motherChecklist?.[k.key]).map((k) => k.label);
  const baby = PNC_NEWBORN_DANGER_KEYS.filter((k) => newbornChecklist?.[k.key]).map((k) => k.label);
  const parts = [];
  if (mother.length) parts.push(`Mother: ${mother.join(', ')}`);
  if (baby.length) parts.push(`Newborn: ${baby.join(', ')}`);
  if (extraNotes && String(extraNotes).trim()) parts.push(String(extraNotes).trim());
  return parts.join(' · ') || null;
}
