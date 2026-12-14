/**
 * Phase 5 remediation controllers (audit Phase 5 High leftovers).
 * Kept separate from hmsPhase5.controller.js (Users/Security screens 14–15).
 */
import * as wards from '../services/wardService.js';
import * as icuClinical from '../services/icuClinicalService.js';
import * as doctorInbox from '../services/doctorInboxService.js';
import * as mch from '../services/mchService.js';

function actorFrom(req) {
  return {
    id: req.user?.id,
    email: req.user?.email || req.profile?.email,
    role: req.role,
  };
}

function handle(err, res) {
  const status = err.status || 400;
  return res.status(status).json({ error: err.message, code: err.code || undefined });
}

export async function wardsKpis(req, res) {
  try {
    res.json(await wards.getWardKpis());
  } catch (err) {
    handle(err, res);
  }
}

export async function wardsBoard(req, res) {
  try {
    res.json(await wards.listWardBoard());
  } catch (err) {
    handle(err, res);
  }
}

export async function wardsAdmit(req, res) {
  try {
    const row = await wards.admitToWard({
      patientId: req.body.patient_id,
      bedId: req.body.bed_id,
      wardCode: req.body.ward_code || 'GEN',
      bedCode: req.body.bed_code,
      diagnosis: req.body.diagnosis,
      sourceModule: req.body.source_module || 'opd',
      sourceId: req.body.source_id || req.body.opd_visit_id,
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function wardsDischarge(req, res) {
  try {
    res.json(
      await wards.dischargeFromWard({
        admissionId: req.params.id,
        summary: req.body.summary,
        actor: actorFrom(req),
        req,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function wardsBedFree(req, res) {
  try {
    res.json(await wards.markBedFree(req.params.bedId, actorFrom(req), req));
  } catch (err) {
    handle(err, res);
  }
}

export async function icuChartAdd(req, res) {
  try {
    const result = await icuClinical.addIcuChartEntry({
      patientId: req.body.patient_id,
      bedId: req.body.bed_id,
      admissionRecordId: req.body.admission_record_id,
      vitalSigns: req.body.vital_signs || {},
      gcs: req.body.gcs || {},
      fluid: req.body.fluid || {},
      ventilator: req.body.ventilator || {},
      observationNotes: req.body.observation_notes,
      conditionStatus: req.body.condition_status,
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(result);
  } catch (err) {
    handle(err, res);
  }
}

export async function icuChartTrend(req, res) {
  try {
    res.json(await icuClinical.listIcuChartTrend(req.params.patientId, { limit: req.query.limit }));
  } catch (err) {
    handle(err, res);
  }
}

export async function icuMarAdd(req, res) {
  try {
    const row = await icuClinical.addMarEntry({
      patientId: req.body.patient_id,
      admissionRecordId: req.body.admission_record_id,
      medicineName: req.body.medicine_name,
      dose: req.body.dose,
      route: req.body.route,
      highRisk: Boolean(req.body.high_risk),
      doubleCheckBy: req.body.double_check_by,
      prescriptionId: req.body.prescription_id,
      notes: req.body.notes,
      actor: actorFrom(req),
      req,
    });
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function icuMarList(req, res) {
  try {
    res.json(await icuClinical.listMar(req.params.patientId));
  } catch (err) {
    handle(err, res);
  }
}

export async function icuConfirm(req, res) {
  try {
    res.json(
      await icuClinical.confirmIcuAdmissionSide({
        admissionRecordId: req.params.id,
        side: req.body.side,
        actor: actorFrom(req),
        req,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function doctorInboxList(req, res) {
  try {
    res.json(
      await doctorInbox.listDoctorInbox({
        userId: req.user?.id,
        includeAcked: req.query.all === '1',
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function doctorInboxAck(req, res) {
  try {
    res.json(
      await doctorInbox.acknowledgeInboxItem({
        userId: req.user?.id,
        notificationId: req.body.notification_id,
        labOrderId: req.body.lab_order_id,
        inboxItemId: req.body.inbox_item_id,
        followUpAction: req.body.follow_up_action,
        actor: actorFrom(req),
        req,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function doctorInboxEscalate(req, res) {
  try {
    res.json(
      await doctorInbox.escalateUnackedCriticals({
        olderThanMinutes: Number(req.body.older_than_minutes) || 30,
        actor: actorFrom(req),
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function doctorClockOutHandoff(req, res) {
  try {
    res.json(
      await doctorInbox.handoffInboxOnClockOut({
        fromUserId: req.user?.id,
        toUserId: req.body.to_user_id,
        actor: actorFrom(req),
        req,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityExpected(req, res) {
  try {
    const [expected, referralIns] = await Promise.all([
      mch.listExpectedArrivals(),
      mch.listMaternityReferralIns({ status: req.query.status || 'expected' }),
    ]);
    res.json({ expected_anc: expected, referral_ins: referralIns });
  } catch (err) {
    handle(err, res);
  }
}

export async function maternityReferralInCreate(req, res) {
  try {
    const row = await mch.createMaternityReferralIn(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}
