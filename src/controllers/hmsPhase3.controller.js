/**
 * Phase 3 HMS controllers — ANC, Maternity, PNC, Immunization, Family planning.
 */
import * as mch from '../services/mchService.js';
import { canAccessHiv, maskPregnancyHiv } from '../utils/hivPrivacy.js';
import { openReferralsByPatientIds } from '../services/referralService.js';

function actorFrom(req) {
  return {
    id: req.user?.id,
    email: req.user?.email || req.profile?.email,
    role: req.role,
  };
}

function handle(err, res) {
  const status = err.status || (err.code === 'DUPLICATE_PATIENT' ? 409 : 400);
  const payload = { error: err.message, code: err.code || undefined };
  if (err.duplicates) payload.duplicates = err.duplicates;
  return res.status(status).json(payload);
}

// ---------- ANC ----------
export async function ancKpis(req, res) {
  try {
    res.json(await mch.getAncKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function ancList(req, res) {
  try {
    const rows = await mch.listPregnancies({
      status: req.query.status || 'active',
      q: req.query.q || '',
      patientId: req.query.patient_id || null,
      includeReferred: req.query.include_referred === '1',
    });
    // REQ-35: mask HIV status unless can_access_hiv
    const allowed = canAccessHiv(req);
    let openByPatient = {};
    try {
      openByPatient = await openReferralsByPatientIds((rows || []).map((r) => r.patient_id));
    } catch {
      openByPatient = {};
    }
    res.json(
      (rows || []).map((r) => {
        const masked = maskPregnancyHiv(r, allowed);
        const referral = openByPatient[r.patient_id] || null;
        return {
          ...masked,
          open_referral: referral,
          referral_status_label: referral?.status_label || null,
        };
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function ancRegister(req, res) {
  try {
    const row = await mch.registerPregnancy(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

/** REQ-53/54: dating-scan EDD, birth plan, Td history */
export async function ancUpdatePregnancy(req, res) {
  try {
    const row = await mch.updatePregnancy(req.params.pregnancyId, req.body || {}, actorFrom(req), req);
    res.json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function ancVisits(req, res) {
  try {
    res.json(await mch.listAncVisits(req.params.pregnancyId));
  } catch (err) {
    handle(err, res);
  }
}

export async function ancSaveVisit(req, res) {
  try {
    const row = await mch.saveAncVisit(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    if (err.code === 'CARE_PLAN_REQUIRED' || err.code === 'CARE_PLAN_INTERVAL') {
      return res.status(err.status || 400).json({ error: err.message, code: err.code });
    }
    handle(err, res);
  }
}

export async function ancDefaulters(req, res) {
  try {
    res.json(await mch.listAncDefaulters());
  } catch (err) {
    handle(err, res);
  }
}

export async function ancReferMaternity(req, res) {
  try {
    res.json(await mch.referToMaternity(req.params.pregnancyId, actorFrom(req), req));
  } catch (err) {
    handle(err, res);
  }
}

export async function ancDefaulterCall(req, res) {
  try {
    res.json(
      await mch.recordAncDefaulterCall(req.params.pregnancyId, req.body || {}, actorFrom(req), req)
    );
  } catch (err) {
    handle(err, res);
  }
}

// ---------- Maternity ----------
export async function maternityKpis(req, res) {
  try {
    res.json(await mch.getMaternityKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityBoard(req, res) {
  try {
    const board = await mch.listLabourBoard();
    // REQ-7 / REQ-35: field-level HIV gate (same flag as PortalGuard / HivPortal)
    const canHiv = canAccessHiv(req);
    if (canHiv) return res.json(board);
    res.json(
      (board || []).map((row) => {
        if (!row?.pregnancy) return row;
        return {
          ...row,
          pregnancy: maskPregnancyHiv(row.pregnancy, false),
        };
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityAdmit(req, res) {
  try {
    const row = await mch.admitToLabour(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityPartographList(req, res) {
  try {
    res.json(await mch.listPartograph(req.params.admissionId));
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityPartographAdd(req, res) {
  try {
    const row = await mch.addPartographEntry(req.params.admissionId, req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityDelivery(req, res) {
  try {
    const row = await mch.saveDelivery(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

/** REQ-18 — blood + key drug stock on labour board + department alerts */
export async function maternityStock(req, res) {
  try {
    const stock = await import('../services/departmentStockAlertService.js');
    let snapshot;
    try {
      snapshot = await stock.getMaternityStockSnapshot();
    } catch (e) {
      console.warn('[maternityStock] snapshot failed:', e.message);
      snapshot = {
        drugs: [
          { kind: 'drug', key: 'oxytocin', label: 'oxytocin', quantity: 0, threshold: 10, status: 'critical' },
          { kind: 'drug', key: 'misoprostol', label: 'misoprostol', quantity: 0, threshold: 10, status: 'critical' },
          { kind: 'drug', key: 'magnesium sulfate', label: 'magnesium sulfate', quantity: 0, threshold: 5, status: 'critical' },
          { kind: 'drug', key: 'tranexamic acid', label: 'tranexamic acid', quantity: 0, threshold: 5, status: 'critical' },
        ],
        blood: [],
        generated_at: new Date().toISOString(),
        _degraded: true,
      };
    }
    let alerts = [];
    try {
      alerts = await stock.listDepartmentStockAlerts({ department: 'maternity' });
      await stock.syncMaternityStockAlerts({ actor: actorFrom(req), req }).catch(() => null);
      const alertsFresh = await stock.listDepartmentStockAlerts({ department: 'maternity' });
      if (alertsFresh.length) alerts = alertsFresh;
    } catch (e) {
      console.warn('[maternityStock] alerts failed:', e.message);
    }
    res.json({ snapshot, alerts });
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityStockAck(req, res) {
  try {
    const stock = await import('../services/departmentStockAlertService.js');
    const row = await stock.acknowledgeStockAlert(req.params.id, actorFrom(req));
    res.json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityDeliveries(req, res) {
  try {
    res.json(await mch.listDeliveries({ limit: Number(req.query.limit) || 50 }));
  } catch (err) {
    handle(err, res);
  }
}

// ---------- PNC ----------
export async function pncKpis(req, res) {
  try {
    res.json(await mch.getPncKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function pncDue(req, res) {
  try {
    const rows = await mch.listPncDue({ includeMissed: req.query.missed !== '0' });
    let openByPatient = {};
    try {
      openByPatient = await openReferralsByPatientIds((rows || []).map((r) => r.mother_id));
    } catch {
      openByPatient = {};
    }
    res.json(
      (rows || []).map((r) => {
        const referral = openByPatient[r.mother_id] || null;
        return {
          ...r,
          open_referral: referral,
          referral_status_label: referral?.status_label || null,
        };
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function pncSaveVisit(req, res) {
  try {
    const row = await mch.savePncVisit(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

// ---------- Immunization ----------
export async function immKpis(req, res) {
  try {
    res.json(await mch.getImmKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function immScheduleList(req, res) {
  try {
    res.json(await mch.listImmunizationSchedule());
  } catch (err) {
    handle(err, res);
  }
}

export async function immScheduleUpsert(req, res) {
  try {
    const row = await mch.upsertImmunizationSchedule(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function immCards(req, res) {
  try {
    res.json(
      await mch.listVaccineCards({
        status: req.query.status || null,
        overdueOnly: req.query.overdue === '1',
        newbornOnly: req.query.newborn === '1',
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function immCard(req, res) {
  try {
    res.json(await mch.getChildVaccineCard(req.params.patientId));
  } catch (err) {
    handle(err, res);
  }
}

export async function immRegisterChild(req, res) {
  try {
    const row = await mch.registerImmChild(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function immRecordDose(req, res) {
  try {
    const row = await mch.recordVaccineDose(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

// ---------- Family planning ----------
export async function fpKpis(req, res) {
  try {
    res.json(await mch.getFpKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function fpMethods(req, res) {
  try {
    res.json(await mch.listFpMethods());
  } catch (err) {
    handle(err, res);
  }
}

/** REQ-32: shared drug catalogue (same medicines table as Pharmacy). */
export async function fpMedicines(req, res) {
  try {
    const { listStock } = await import('../services/stockService.js');
    res.json(await listStock({ search: req.query.search || '' }));
  } catch (err) {
    handle(err, res);
  }
}

/** REQ-10: DTG + iron counselling check for ANC. */
export async function ancDtgIronCheck(req, res) {
  try {
    const { evaluateDtgIronFlag } = await import('../services/pharmacyRulesService.js');
    res.json(
      await evaluateDtgIronFlag({
        patientId: req.query.patient_id || req.body?.patient_id,
        ironGiven: req.query.iron_folate_given === '1' || req.body?.iron_folate_given,
        regimenText: req.query.regimen || req.body?.regimen,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function fpClients(req, res) {
  try {
    res.json(await mch.listFpClients({ overdueOnly: req.query.overdue === '1' }));
  } catch (err) {
    handle(err, res);
  }
}

export async function fpSave(req, res) {
  try {
    const row = await mch.saveFpEncounter(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    if (err.code === 'PREGNANCY_CHECK_REQUIRED') {
      return res.status(err.status || 400).json({ error: err.message, code: err.code });
    }
    handle(err, res);
  }
}

export async function mchHomeCounts(req, res) {
  try {
    res.json(await mch.getMchHomeCounts());
  } catch (err) {
    handle(err, res);
  }
}
