# Manual steps — Admin 2FA (TOTP) + MessageBird SMS + prior ops

Code for these features is in the repo. Complete the host/Supabase/MessageBird steps below so they work in your environment.

---

## A. Admin 2FA — Supabase TOTP

1. Open [Supabase Dashboard](https://supabase.com/dashboard) → your project → **Authentication** → **Multi-Factor / MFA** (or Providers).
2. Enable **TOTP** (authenticator app).
3. In `backend/.env` set:
   ```bash
   ENABLE_SUPABASE_MFA=true
   # Keep enforcement off until Admin has enrolled successfully:
   ENABLE_MFA_ENFORCEMENT=false
   ```
4. Restart the API (`cd backend && npm start`).
5. Log in as **Administrator** → you should be redirected to `/mfa`.
6. Scan the QR code with Google Authenticator / Authy / etc., enter the 6-digit code → continue into HMS.
7. Sign out and sign in again → challenge page only (no QR) → enter code.
8. When that works, set:
   ```bash
   ENABLE_MFA_ENFORCEMENT=true
   ```
   Restart API. Unverified Admin sessions (`aal1`) receive `403` with `code: MFA_REQUIRED` on HMS APIs.

**Verify**

| Check | Expected |
|-------|----------|
| `GET /api/auth/mfa/status` (Admin token) | `provider_configured: true`, `provider: supabase_totp` |
| Security portal | Shows Supabase TOTP label (not “provider TODO”) |
| Admin without TOTP while enforcement on | Blocked from `/hms/*` APIs |

### A.1 HIV-flagged staff MFA (REQ-43)

Same TOTP flow as Admin. Profiles with `can_access_hiv` get `mfa_required` on create/update; auth middleware also treats the HIV flag as MFA-required. Apply `20261216_easy_ni_batch1.sql` to backfill existing HIV users, then enroll via `/mfa` before turning on `ENABLE_MFA_ENFORCEMENT`.

---

## B. Appointment SMS — Brevo

1. Create a [Brevo](https://app.brevo.com/) account (free tier).
2. **SMTP & API** → **API keys** → create a key; copy it.
3. **Transactional → SMS** (or **Campaigns → SMS**): add a **Sender ID** (letters/digits, max 11 chars, e.g. `StDominic`). Some countries require sender registration before live delivery.
4. In `backend/.env`:
   ```bash
   SMS_PROVIDER=brevo
   SMS_ENABLED=true
   BREVO_API_KEY=your_brevo_api_key
   BREVO_SMS_SENDER=StDominic
   ```
   For automated tests / local without credit, use `SMS_PROVIDER=mock` instead (logs SMS to the API console).
5. Restart the API.
6. Book an appointment for **tomorrow** with **Send SMS reminder the day before** checked and a phone number (include country, e.g. `03XXXXXXXXX` or `+92…`).
7. On Appointments → **Send SMS reminders** (or `cd backend && npm run sms:reminders`).
8. Confirm in Brevo **Transactional SMS** logs; appointment `hms_status` becomes **reminded**.

**Crontab example** (07:00 daily, tomorrow’s list):

```cron
0 7 * * * cd /path/to/Memon/backend && /usr/bin/node scripts/send-appointment-reminders.js >> /var/log/hms-sms.log 2>&1
```

---

## B2. Easy NI Batch 2 (ANC / Maternity fields)

**File:** `supabase/migrations/20261216_easy_ni_batch2.sql`

1. Run in Supabase SQL Editor (adds `booking_tests`, `urine_protein`, newborn care + third-stage/maternal vitals columns).
2. Restart API: `npm start`
3. Smoke as `acc-midwife@memon1.local`:
   - `/hms/anc` — booking-test checklist toggles; urine protein on visit + history
   - `/hms/maternity` — Record delivery: third-stage, mother vitals, essential newborn care; read-back after save

---

## C. Prior Phase 7 ops (still useful)

### Patient photos storage

**File:** `backend/supabase/migrations/20261106_phase7_patient_photos.sql`

1. Run in Supabase SQL Editor.
2. Confirm Storage bucket `patient-photos` exists and is Public.

### Restart API + frontend

```bash
cd backend && npm start
cd frontend && npm run dev -- --host 127.0.0.1 --port 5173
```

### EOD mark-missed cron (optional)

```bash
cd backend && npm run eod:mark-missed
# crontab: 5 0 * * * cd /path/to/backend && node scripts/eod-mark-missed.js
```

### Clinical role split (if not applied)

**File:** `backend/supabase/migrations/20261107_clinical_role_split.sql`

1. Run Statement 1 alone: `ALTER TYPE ... ADD VALUE 'Clerk'`
2. Then Statement 2: migrate Receptionist/RecordsOfficer → Clerk

---

## Env summary (new)

| Variable | Purpose |
|----------|---------|
| `ENABLE_SUPABASE_MFA` | Soft MFA UX + status “configured” |
| `ENABLE_MFA_ENFORCEMENT` | Hard `aal2` gate on HMS APIs |
| `SMS_PROVIDER` | `mock` or `brevo` |
| `SMS_ENABLED` | Master switch (`false` skips sends) |
| `BREVO_API_KEY` | Brevo SMTP & API key |
| `BREVO_SMS_SENDER` | Alphanumeric sender (max 11 chars) |
