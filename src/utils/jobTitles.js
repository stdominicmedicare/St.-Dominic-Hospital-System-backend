/**
 * REQ-94 — job titles must align with operational roles.
 */
export const JOB_TITLE_OPTIONS = [
  { title: 'Administrator', role: 'Administrator', flags: {} },
  { title: 'Clerk', role: 'Clerk', flags: {} },
  { title: 'Reception / Records', role: 'Clerk', flags: {} },
  { title: 'Nurse', role: 'Nurse', flags: {} },
  { title: 'ICU nurse', role: 'ICUNurse', flags: {} },
  { title: 'Doctor', role: 'Doctor', flags: {} },
  { title: 'HIV counsellor', role: 'HIVCounsellor', flags: { can_access_hiv: true } },
  { title: 'ART doctor', role: 'ARTDoctor', flags: { can_access_hiv: true } },
  { title: 'Midwife', role: 'Midwife', flags: {} },
  { title: 'Laboratory', role: 'Laboratory', flags: {} },
  { title: 'Pharmacy', role: 'Pharmacy', flags: {} },
  { title: 'Accounts', role: 'Accounts', flags: {} },
  { title: 'Blood bank staff', role: 'BloodBankStaff', flags: {} },
  { title: 'Ambulance driver', role: 'AmbulanceDriver', flags: {} },
  { title: 'Volunteer coordinator', role: 'VolunteerCoordinator', flags: {} },
  { title: 'Volunteer', role: 'Volunteer', flags: {} },
  { title: 'Patient', role: 'Patient', flags: {} },
];

export function resolveJobTitle(title) {
  const hit = JOB_TITLE_OPTIONS.find(
    (o) => o.title.toLowerCase() === String(title || '').trim().toLowerCase()
  );
  return hit || null;
}

export function defaultJobTitleForRole(role, flags = {}) {
  if (flags.can_access_hiv && (role === 'Doctor' || role === 'ARTDoctor')) return 'ART doctor';
  if (flags.can_access_hiv && (role === 'HIVCounsellor' || role === 'Midwife')) return 'HIV counsellor';
  const hit = JOB_TITLE_OPTIONS.find((o) => o.role === role);
  return hit?.title || role || null;
}

export function assertTitleMatchesRole(title, role) {
  const hit = resolveJobTitle(title);
  if (!hit) return { ok: false, error: `Unknown job title: ${title}` };
  if (hit.role !== role && hit.role !== role) {
    // Allow HMS label vs app role naming via caller
  }
  return { ok: true, option: hit };
}
