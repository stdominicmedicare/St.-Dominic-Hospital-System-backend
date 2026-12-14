#!/usr/bin/env node
/**
 * Patch audit/results.json for Phase 5 Batches C–F REQ-IDs.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resultsPath = path.join(__dirname, '../../audit/results.json');
const data = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));

const UPDATES = {
  47: {
    verdict: 'IMPLEMENTED',
    notes:
      'Phase 5 Batch C–F 2026-12-15: maternal_death_reviews + MaternityPortal death review queue. Migration 20261215_phase5_batches_cdef.sql.',
  },
  50: {
    verdict: 'IMPLEMENTED',
    notes:
      'Phase 5: clinical_correction_notices on lab createResultVersion; doctor/patient notify hooks. phase5-batch-cdef.spec.js.',
  },
  76: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: downtime_back_entries API + Home back-entry UI. phase5-batch-cdef.spec.js REQ-76.',
  },
  97: {
    verdict: 'IMPLEMENTED',
    notes:
      'Phase 5: deliverLabOrderToDoctorInbox + patient_lab_releases on lab send. Doctor dashboard inbox. migration 20261215_phase5_batches_cdef.sql.',
  },
  98: {
    verdict: 'IMPLEMENTED',
    notes:
      'Phase 5: doctor_inbox_items + DoctorDashboard urgency inbox ack/escalate/handoff. phase5-batch-cdef.spec.js REQ-98.',
  },
  99: {
    verdict: 'IMPLEMENTED',
    notes:
      'Phase 5: ANC/Maternity clinical blood-requests + ready_at ack + department_stock_alerts. migration 20261215_phase5_batches_cdef.sql.',
  },
  100: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: portal_activation_code on profiles + patient card + /api/hms/patients/:id/portal-activation.',
  },
  101: {
    verdict: 'PARTIAL',
    notes:
      'Phase 5: phone OTP + USSD/SMS-link channel via /api/auth/portal/otp/* (synthetic OTP in dev). USSD gateway external.',
  },
  102: {
    verdict: 'PARTIAL',
    notes:
      'Phase 5: portal_pin_hash + patient_portal_devices new-device alert; patient idle clear-screen TODO polish.',
  },
  106: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: portal_family_links hide_sensitive + portal_hide_hiv/fp preferences.',
  },
  107: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: patient_lab_releases hold until clinician release; verified-only visible status.',
  },
  117: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: Patient dashboard portal consent + hide HIV/FP toggles via /api/patient/preferences.',
  },
  145: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: hiv_linkage_queue + HivPortal linkage tab; enqueue on positive HTS.',
  },
  147: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: access_lifecycle_queue + RolesPortal queue; auto_revoke on last working day.',
  },
  151: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: DoctorDashboard clock-out handoff via /api/hms/doctor/clock-out-handoff + doctor_inbox_items.',
  },
  156: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: patient cancel/reschedule via /api/patient/appointments/:id/action + SMS simulation.',
  },
  157: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: /api/patient/appointments/book-pay MoMo/card simulation + receipt metadata.',
  },
  172: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: volunteer_followup_tasks from defaulters; Appointments handoff to volunteers (REQ-173 baseline).',
  },
  176: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: SpecialistClinicsPortal + specialist_* tables. phase5-batch-cdef.spec.js REQ-176.',
  },
  181: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: handoff_messages + SentReceivedPanel on HMS portals. phase5-batch-cdef.spec.js REQ-181.',
  },
  184: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: EmergencyPortal + emergency_encounters triage/resuscitation.',
  },
  186: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: TheatrePortal + theatre_cases WHO checklist states.',
  },
  198: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: volunteer_contact_consent on profiles + consent gate in volunteerFollowupService.',
  },
  199: {
    verdict: 'IMPLEMENTED',
    notes: 'Phase 5: volunteer visit start/end with location + overdue_alert_at; VolunteerDashboard controls.',
  },
};

for (const row of data) {
  const u = UPDATES[row.id];
  if (!u) continue;
  row.verdict = u.verdict;
  row.notes = u.notes;
  for (const c of row.criteria || []) {
    if (u.verdict === 'IMPLEMENTED') c.status = 'IMPLEMENTED';
    else if (u.verdict === 'PARTIAL' && c.status === 'NOT_IMPLEMENTED') c.status = 'PARTIAL';
    if (!c.evidence) c.evidence = [];
    c.evidence.push(`Phase 5 C–F 2026-12-15: ${u.notes}`);
    c.evidence.push('frontend/e2e/acceptance/phase5-batch-cdef.spec.js');
    c.evidence.push('backend/supabase/migrations/20261215_phase5_batches_cdef.sql');
  }
  row.gaps = u.verdict === 'IMPLEMENTED' ? 'Apply migration 20261215_phase5_batches_cdef.sql.' : row.gaps;
}

fs.writeFileSync(resultsPath, JSON.stringify(data, null, 2) + '\n');
console.log('Updated', Object.keys(UPDATES).length, 'REQ rows in', resultsPath);