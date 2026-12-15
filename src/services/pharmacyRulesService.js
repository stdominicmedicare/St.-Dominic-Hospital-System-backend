/**
 * Phase 6 pharmacy clinical rules: interactions (REQ-9), DTG+iron (REQ-10), substitutes.
 * Policy: warn + acknowledge by default (hard_block only when rule.hard_block=true).
 */
import { supabase } from '../config/supabase.js';

const FALLBACK_RULES = [
  {
    drug_a_pattern: 'dolutegravir|dtg',
    drug_b_pattern: 'iron|ferrous|folate|fe\\b',
    severity: 'warn',
    message: 'DTG + iron/folate: separate doses by at least 2–6 hours',
    counselling: 'Counsel: take DTG either 2 hours before or 6 hours after iron/calcium products.',
    hard_block: false,
  },
  {
    drug_a_pattern: 'warfarin',
    drug_b_pattern: 'aspirin|ibuprofen|nsaid',
    severity: 'warn',
    message: 'Anticoagulant + NSAID/aspirin increases bleeding risk',
    counselling: 'Counsel on bleeding signs; consider alternative analgesic.',
    hard_block: false,
  },
];

function drugLabel(item) {
  return String(
    item?.medicine?.name ||
      item?.medication_text ||
      item?.name ||
      item?.medication ||
      ''
  ).toLowerCase();
}

function matchesPattern(text, pattern) {
  if (!text || !pattern) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return String(text).toLowerCase().includes(String(pattern).toLowerCase());
  }
}

let _rulesCache = null;
let _rulesCacheAt = 0;

async function loadRules() {
  const now = Date.now();
  if (_rulesCache && now - _rulesCacheAt < 60_000) return _rulesCache;
  const { data, error } = await supabase
    .from('drug_interaction_rules')
    .select('*')
    .eq('is_active', true);
  _rulesCache = error || !data?.length ? FALLBACK_RULES : data;
  _rulesCacheAt = now;
  return _rulesCache;
}

/**
 * Evaluate pairwise interactions across prescription item labels + optional extra labels
 * (e.g. active ART regimen, ANC iron_folate_given).
 */
export async function evaluateInteractions({ items = [], extraLabels = [] } = {}) {
  const labels = [
    ...items.map((it) => ({ id: it.id || null, label: drugLabel(it) })),
    ...extraLabels
      .filter(Boolean)
      .map((l) => ({ id: null, label: String(l).toLowerCase() })),
  ].filter((x) => x.label);

  const rules = await loadRules();
  const warnings = [];
  const seen = new Set();

  for (const rule of rules) {
    const hitsA = labels.filter((l) => matchesPattern(l.label, rule.drug_a_pattern));
    const hitsB = labels.filter((l) => matchesPattern(l.label, rule.drug_b_pattern));
    if (!hitsA.length || !hitsB.length) continue;
    // Require distinct sides when both come from same list
    const pairKey = `${rule.drug_a_pattern}::${rule.drug_b_pattern}`;
    if (seen.has(pairKey)) continue;
    // Avoid self-match on identical single label
    const distinct =
      hitsA.some((a) => hitsB.some((b) => a.label !== b.label || a.id !== b.id)) ||
      extraLabels.length > 0;
    if (!distinct && hitsA.length + hitsB.length < 2) continue;
    seen.add(pairKey);
    warnings.push({
      severity: rule.severity || 'warn',
      message: rule.message,
      counselling: rule.counselling || null,
      hard_block: Boolean(rule.hard_block),
      code: 'DRUG_INTERACTION',
      drugs: [...new Set([...hitsA, ...hitsB].map((h) => h.label))],
    });
  }

  return {
    warnings,
    hard_blocks: warnings.filter((w) => w.hard_block),
    requires_ack: warnings.some((w) => w.severity === 'warn' || w.severity === 'critical'),
  };
}

/**
 * REQ-10: pregnant / ANC iron + DTG (from regimen or Rx items).
 */
export async function evaluateDtgIronFlag({
  patientId,
  items = [],
  ironGiven = null,
  regimenText = null,
} = {}) {
  let pregnant = false;
  let iron = Boolean(ironGiven);
  let regimen = regimenText || '';

  if (patientId) {
    const { data: anc } = await supabase
      .from('anc_pregnancies')
      .select('id, status')
      .eq('patient_id', patientId)
      .eq('status', 'active')
      .limit(1)
      .maybeSingle();
    pregnant = Boolean(anc);

    if (ironGiven == null) {
      const { data: visit } = await supabase
        .from('anc_visits')
        .select('iron_folate_given, created_at')
        .eq('patient_id', patientId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (visit?.iron_folate_given) iron = true;
    }

    if (!regimen) {
      const { data: enroll } = await supabase
        .from('hiv_enrollments')
        .select('regimen, status')
        .eq('patient_id', patientId)
        .in('status', ['active', 'enrolled', 'on_art'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      regimen = enroll?.regimen || '';
    }

    // Also scan recent prescriptions for DTG (ART may be recorded only as Rx text)
    if (!regimen || !/dtg|dolutegravir/i.test(regimen)) {
      const { data: recentRx } = await supabase
        .from('prescriptions')
        .select('id, medication, status, items:prescription_items(medication_text, medicine:medicines!medicine_id(name))')
        .eq('patient_id', patientId)
        .in('status', ['pending', 'active', 'dispensed'])
        .order('created_at', { ascending: false })
        .limit(5);
      const blob = (recentRx || [])
        .map((rx) => {
          const itemText = (rx.items || [])
            .map((it) => `${it.medication_text || ''} ${it.medicine?.name || ''}`)
            .join(' ');
          return `${rx.medication || ''} ${itemText}`;
        })
        .join(' ');
      if (/dtg|dolutegravir/i.test(blob)) regimen = `${regimen} DTG`.trim();
    }
  }

  const labels = [
    ...items.map(drugLabel),
    regimen,
    iron ? 'iron folate' : '',
  ].filter(Boolean);

  const hasDtg = labels.some((l) => matchesPattern(l, 'dolutegravir|dtg'));
  const hasIron = iron || labels.some((l) => matchesPattern(l, 'iron|ferrous|folate'));
  const fires = Boolean(pregnant && hasDtg && hasIron);

  const counselling =
    'Take dolutegravir (DTG) either 2 hours before or 6 hours after iron/folate. Do not take together.';

  return {
    fires,
    pregnant,
    has_dtg: hasDtg,
    has_iron: hasIron,
    counselling: fires ? counselling : null,
    severity: 'warn',
    code: 'DTG_IRON',
  };
}

/**
 * Suggest in-stock substitutes in same category (or similar name stem).
 */
export async function suggestSubstitutes({ medicineId = null, medicationText = null, limit = 5 } = {}) {
  let category = null;
  let name = medicationText || '';
  if (medicineId) {
    const { data: med } = await supabase
      .from('medicines')
      .select('id, name, category, stock_quantity')
      .eq('id', medicineId)
      .maybeSingle();
    if (med) {
      category = med.category;
      name = med.name || name;
    }
  }

  let q = supabase
    .from('medicines')
    .select(
      'id, name, category, stock_quantity, unit, base_unit, units_per_pack, strength, form, selling_price, price_per_unit'
    )
    .gt('stock_quantity', 0)
    .order('name')
    .limit(40);
  if (medicineId) q = q.neq('id', medicineId);
  if (category) q = q.eq('category', category);
  const { data, error } = await q;
  if (error) throw error;

  let rows = data || [];
  if (!rows.length && name) {
    const stem = String(name).split(/\s+/)[0];
    const { data: byName } = await supabase
      .from('medicines')
      .select(
        'id, name, category, stock_quantity, unit, base_unit, units_per_pack, strength, form, selling_price, price_per_unit'
      )
      .ilike('name', `%${stem}%`)
      .gt('stock_quantity', 0)
      .limit(limit);
    rows = (byName || []).filter((r) => r.id !== medicineId);
  }

  return rows.slice(0, limit).map((r) => ({
    id: r.id,
    name: r.name,
    category: r.category,
    stock_quantity: r.stock_quantity,
    unit: r.base_unit || r.unit,
    strength: r.strength,
    form: r.form,
  }));
}

export function doseSanityNotes(items = []) {
  const notes = [];
  for (const it of items) {
    const qty = Number(it.quantity) || 0;
    const dose = String(it.dosage || '').toLowerCase();
    if (qty <= 0) {
      notes.push({
        item_id: it.id,
        severity: 'warn',
        message: `Quantity missing or zero for ${drugLabel(it) || 'item'}`,
      });
    }
    if (qty > 500) {
      notes.push({
        item_id: it.id,
        severity: 'warn',
        message: `Unusually high quantity (${qty}) for ${drugLabel(it) || 'item'} — confirm dose`,
      });
    }
    if (dose && /0\s*mg|zero/.test(dose)) {
      notes.push({
        item_id: it.id,
        severity: 'warn',
        message: `Dose looks invalid (${it.dosage})`,
      });
    }
  }
  return notes;
}
