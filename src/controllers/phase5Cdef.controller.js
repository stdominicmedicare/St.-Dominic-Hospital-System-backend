/**
 * Phase 5 Batches C–F HTTP handlers.
 */
import * as svc from '../services/phase5CdefService.js';

function actorFrom(req) {
  return {
    id: req.user?.id,
    email: req.user?.email,
    role: req.role,
  };
}

export async function doctorInboxList(req, res) {
  try {
    const userId = req.query.doctor_id || req.user.id;
    res.json(await svc.listDoctorInbox(userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function doctorInboxAck(req, res) {
  try {
    res.json(await svc.acknowledgeDoctorInbox(req.params.id, req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function doctorClockOut(req, res) {
  try {
    res.json(await svc.doctorClockOut(req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function doctorClockIn(req, res) {
  try {
    res.json(await svc.doctorClockIn(actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function clinicalBloodRequest(req, res) {
  try {
    const row = await svc.createClinicalBloodRequest(req.body || {}, actorFrom(req), req);
    res.status(201).json(row);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function bloodReadyAck(req, res) {
  try {
    res.json(await svc.acknowledgeBloodReady(req.params.id, req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function portalActivate(req, res) {
  try {
    res.json(await svc.activatePortalWithCode(req.body || {}));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function portalOtpRequest(req, res) {
  try {
    res.json(await svc.requestPatientOtp(req.body?.phone, req.body?.channel));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}

export async function portalOtpVerify(req, res) {
  try {
    res.json(await svc.verifyPatientOtp(req.body || {}));
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
  }
}

export async function portalPreferences(req, res) {
  try {
  const patientId = req.user?.id;
    res.json(await svc.updatePortalPreferences(patientId, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientLabResults(req, res) {
  try {
    res.json(await svc.listPatientLabResults(req.user.id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function releaseLabToPatient(req, res) {
  try {
    res.json(await svc.releasePatientLabResult(req.params.id, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function heldLabReleases(req, res) {
  try {
    const { data, error } = await (await import('../config/supabase.js')).supabase
      .from('patient_lab_releases')
      .select('*')
      .eq('status', 'held')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function hivLinkageList(req, res) {
  try {
    res.json(await svc.listHivLinkageQueue({ status: req.query.status || 'open' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function hivLinkageClose(req, res) {
  try {
    res.json(await svc.closeHivLinkage(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function accessLifecycleList(req, res) {
  try {
    await svc.runLeaverAutoRevoke().catch(() => {});
    res.json(await svc.listAccessLifecycleQueue(req.query.status || 'pending'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function accessLifecycleCreate(req, res) {
  try {
    res.status(201).json(await svc.createAccessLifecycleRequest(req.body || {}, actorFrom(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function accessLifecycleResolve(req, res) {
  try {
    res.json(await svc.resolveAccessLifecycle(req.params.id, req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function backEntryCreate(req, res) {
  try {
    res.status(201).json(await svc.createBackEntry(req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function backEntryList(req, res) {
  try {
    res.json(await svc.listBackEntries(req.query.status));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function handoffCreate(req, res) {
  try {
    res.status(201).json(await svc.createHandoff(req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function handoffList(req, res) {
  try {
    const portal = req.query.portal || 'lab';
    const direction = req.query.direction || 'received';
    res.json(
      await svc.listHandoffs({
        portal,
        direction,
        userId: req.user.id,
      })
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function handoffPatch(req, res) {
  try {
    res.json(await svc.patchHandoff(req.params.id, req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function maternalDeathCreate(req, res) {
  try {
    res.status(201).json(await svc.recordMaternalDeathReview(req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function maternalDeathList(req, res) {
  try {
    res.json(await svc.listMaternalDeathReviews());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function specialistClinics(req, res) {
  try {
    res.json(await svc.listSpecialistClinics());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function specialistSessions(req, res) {
  try {
    res.json(await svc.listSpecialistSessions(req.query.date));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function specialistConsultSave(req, res) {
  try {
    res.status(201).json(await svc.saveSpecialistConsultation(req.body || {}, actorFrom(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function emergencyList(req, res) {
  try {
    res.json(await svc.listEmergencyEncounters(req.query.status || 'active'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function emergencyCreate(req, res) {
  try {
    res.status(201).json(await svc.createEmergencyEncounter(req.body || {}, actorFrom(req), req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function theatreList(req, res) {
  try {
    res.json(await svc.listTheatreCases(req.query.date));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

export async function theatreCreate(req, res) {
  try {
    res.status(201).json(await svc.createTheatreCase(req.body || {}, actorFrom(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function theatrePatch(req, res) {
  try {
    res.json(await svc.patchTheatreCase(req.params.id, req.body || {}, actorFrom(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientBookPay(req, res) {
  try {
    res.status(201).json(await svc.patientBookWithPayment(req.user.id, req.body || {}, req));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function patientAppointmentAction(req, res) {
  try {
    res.json(await svc.patientCancelOrReschedule(req.user.id, req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function volunteerVisitStart(req, res) {
  try {
    res.json(await svc.startVolunteerVisit(req.params.id, req.body || {}, actorFrom(req)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function volunteerVisitEnd(req, res) {
  try {
    res.json(await svc.endVolunteerVisit(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}

export async function issueActivationCode(req, res) {
  try {
    const code = await svc.ensurePortalActivationCode(req.params.patientId);
    res.json({ patient_id: req.params.patientId, activation_code: code });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}