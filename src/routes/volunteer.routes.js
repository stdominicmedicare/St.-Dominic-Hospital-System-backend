/**
 * Volunteer routes: /api/volunteer/*. Auth + Volunteer role required.
 */
import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/roleGuard.js';
import {
  getProfile,
  updateAvailability,
  getDonationRequests,
  acceptDonationRequest,
  getMyDonations,
  getFollowupTasks,
  patchFollowupTask,
} from '../controllers/volunteer.controller.js';
import * as p5c from '../controllers/phase5Cdef.controller.js';

const router = Router();

router.use(authMiddleware);
router.use(requireRole('Volunteer', 'VolunteerCoordinator', 'Admin'));

router.get('/profile', getProfile);
router.patch('/availability', updateAvailability);
router.get('/donation-requests', getDonationRequests);
router.post('/donation-requests/:id/accept', acceptDonationRequest);
router.get('/donations', getMyDonations);
router.get('/followup-tasks', getFollowupTasks);
router.patch('/followup-tasks/:id', patchFollowupTask);
router.post('/followup-tasks/:id/visit-start', p5c.volunteerVisitStart);
router.post('/followup-tasks/:id/visit-end', p5c.volunteerVisitEnd);

export default router;
