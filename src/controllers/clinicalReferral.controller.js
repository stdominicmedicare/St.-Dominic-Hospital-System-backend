/**
 * REQ-2 — Clinical doctor referral API.
 */
import { supabase } from '../config/supabase.js';
import * as referrals from '../services/referralService.js';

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

export async function create(req, res) {
  try {
    const row = await referrals.createReferral(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

/** Convenience: ANC pregnancy → doctor referral. */
export async function createFromAnc(req, res) {
  try {
    const pregnancyId = req.params.pregnancyId;
    const { data: preg, error } = await supabase
      .from('anc_pregnancies')
      .select('id, patient_id')
      .eq('id', pregnancyId)
      .single();
    if (error || !preg) return res.status(404).json({ error: 'Pregnancy not found' });

    const body = {
      ...(req.body || {}),
      patient_id: preg.patient_id,
      source_module: 'anc',
      source_record_type: 'anc_pregnancy',
      source_record_id: pregnancyId,
      reason: (req.body || {}).reason || 'ANC refer to doctor',
      urgency: (req.body || {}).urgency || 'urgent',
    };
    const row = await referrals.createReferral(body, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

/** Convenience: PNC → doctor referral (patient = mother). */
export async function createFromPnc(req, res) {
  try {
    const bodyIn = req.body || {};
    if (!bodyIn.patient_id && !bodyIn.mother_id) {
      return res.status(400).json({ error: 'patient_id (mother) is required' });
    }
    const body = {
      ...bodyIn,
      patient_id: bodyIn.patient_id || bodyIn.mother_id,
      source_module: 'pnc',
      source_record_type: bodyIn.source_record_type || 'pnc_schedule',
      source_record_id: bodyIn.source_record_id || bodyIn.schedule_id || null,
      reason: bodyIn.reason || bodyIn.danger_signs || 'PNC danger signs — refer to doctor',
      urgency: bodyIn.urgency || 'urgent',
    };
    const row = await referrals.createReferral(body, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    handle(err, res);
  }
}

export async function inbox(req, res) {
  try {
    res.json(
      await referrals.listReferralInbox({
        status: req.query.status || null,
        limit: req.query.limit,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function list(req, res) {
  try {
    res.json(
      await referrals.listReferrals({
        patientId: req.query.patient_id || null,
        sourceModule: req.query.source_module || null,
        sourceRecordId: req.query.source_record_id || null,
        status: req.query.status || null,
        openOnly: req.query.open === '1',
        limit: req.query.limit,
      })
    );
  } catch (err) {
    handle(err, res);
  }
}

export async function updateStatus(req, res) {
  try {
    const row = await referrals.updateReferralStatus(
      req.params.id,
      req.body || {},
      actorFrom(req),
      req
    );
    res.json(row);
  } catch (err) {
    handle(err, res);
  }
}
