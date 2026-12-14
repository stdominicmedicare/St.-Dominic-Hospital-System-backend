/**
 * Outbound SMS — mock (default for tests) or Brevo transactional SMS.
 * MessageBird remains as a fallback if SMS_PROVIDER=messagebird.
 *
 * Env:
 *   SMS_PROVIDER=mock|brevo|messagebird
 *   SMS_ENABLED=true|false
 *   BREVO_API_KEY=
 *   BREVO_SMS_SENDER=StDominic
 *   MESSAGEBIRD_ACCESS_KEY=          (legacy)
 *   MESSAGEBIRD_ORIGINATOR=StDominic (legacy)
 */

const BREVO_URL = 'https://api.brevo.com/v3/transactionalSMS/send';
const MESSAGEBIRD_URL = 'https://rest.messagebird.com/messages';

export function smsConfig() {
  const raw = (process.env.SMS_PROVIDER || 'mock').toLowerCase();
  const provider = ['brevo', 'messagebird', 'mock'].includes(raw) ? raw : 'mock';
  const enabled = process.env.SMS_ENABLED !== 'false';
  const originator =
    process.env.BREVO_SMS_SENDER ||
    process.env.MESSAGEBIRD_ORIGINATOR ||
    'StDominic';
  return {
    provider,
    enabled,
    originator,
    accessKeyConfigured: Boolean(
      process.env.BREVO_API_KEY || process.env.MESSAGEBIRD_ACCESS_KEY
    ),
  };
}

/** Normalize local numbers toward E.164 when possible. */
export function normalizePhone(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/[\s()-]/g, '');
  if (!s) return null;
  if (s.startsWith('+')) return s;
  if (s.startsWith('00')) return `+${s.slice(2)}`;
  // Pakistan mobile 03XXXXXXXXX (11 digits)
  if (/^0\d{10}$/.test(s)) return `+92${s.slice(1)}`;
  // Ghana local 0XXXXXXXXX (10 digits)
  if (/^0\d{9}$/.test(s)) return `+233${s.slice(1)}`;
  if (/^\d{10,15}$/.test(s)) return `+${s}`;
  return s;
}

async function sendViaBrevo({ phone, body, meta, originator }) {
  const key = process.env.BREVO_API_KEY;
  if (!key) {
    return { ok: false, error: 'BREVO_API_KEY not set', skipped: true };
  }
  const sender = String(originator).replace(/[^A-Za-z0-9]/g, '').slice(0, 11) || 'StDominic';
  const recipient = phone.startsWith('+') ? phone.slice(1) : phone;
  const res = await fetch(BREVO_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': key,
    },
    body: JSON.stringify({
      sender,
      recipient,
      content: String(body),
      type: 'transactional',
      tag: meta.tag || 'appointment-reminder',
      unicodeEnabled: true,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      json?.message ||
      json?.error ||
      (Array.isArray(json?.code) ? JSON.stringify(json) : null) ||
      `Brevo HTTP ${res.status}`;
    console.error('[sms:brevo] failed', errMsg, json);
    return { ok: false, error: errMsg, to: phone };
  }
  return {
    ok: true,
    mocked: false,
    providerMessageId: json?.messageId != null ? String(json.messageId) : null,
    to: phone,
  };
}

async function sendViaMessageBird({ phone, body, meta, originator }) {
  const key = process.env.MESSAGEBIRD_ACCESS_KEY;
  if (!key) {
    return { ok: false, error: 'MESSAGEBIRD_ACCESS_KEY not set', skipped: true };
  }
  const form = new URLSearchParams();
  form.set('originator', originator);
  form.set('recipients', phone);
  form.set('body', String(body));
  if (meta.reference) form.set('reference', String(meta.reference).slice(0, 32));

  const res = await fetch(MESSAGEBIRD_URL, {
    method: 'POST',
    headers: {
      Authorization: `AccessKey ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      json?.errors?.[0]?.description || json?.error || `MessageBird HTTP ${res.status}`;
    console.error('[sms:messagebird] failed', errMsg, json);
    return { ok: false, error: errMsg, to: phone };
  }
  return {
    ok: true,
    mocked: false,
    providerMessageId: json?.id || json?.recipients?.items?.[0]?.messageId || null,
    to: phone,
  };
}

/**
 * @param {{ to: string, body: string, meta?: object }} opts
 */
export async function sendSms({ to, body, meta = {} }) {
  const cfg = smsConfig();
  const phone = normalizePhone(to);
  if (!phone) {
    return { ok: false, error: 'Missing or invalid phone number', skipped: true };
  }
  if (!body || !String(body).trim()) {
    return { ok: false, error: 'Empty SMS body', skipped: true };
  }
  if (!cfg.enabled) {
    return { ok: false, error: 'SMS_ENABLED=false', skipped: true };
  }

  if (cfg.provider === 'mock') {
    console.info('[sms:mock]', { to: phone, body: String(body).slice(0, 160), meta });
    return {
      ok: true,
      mocked: true,
      providerMessageId: `mock-${Date.now()}`,
      to: phone,
    };
  }

  try {
    if (cfg.provider === 'brevo') {
      return await sendViaBrevo({ phone, body, meta, originator: cfg.originator });
    }
    return await sendViaMessageBird({ phone, body, meta, originator: cfg.originator });
  } catch (err) {
    console.error(`[sms:${cfg.provider}] exception`, err.message);
    return { ok: false, error: err.message, to: phone };
  }
}

/** Clinics whose name must not appear in patient-facing SMS (REQ-38). */
const SENSITIVE_CLINICS = new Set([
  'hiv',
  'hts',
  'art',
  'anc',
  'maternity',
  'pnc',
  'fp',
  'family_planning',
  'family-planning',
  'sti',
  'tb',
]);

/**
 * Neutral clinic label for SMS / receipts (REQ-38).
 * Sensitive clinics → "Special clinic"; others keep a readable label.
 */
export function neutralClinicLabel(clinic) {
  const raw = String(clinic || 'clinic').trim();
  const key = raw.toLowerCase().replace(/\s+/g, '_');
  if (SENSITIVE_CLINICS.has(key) || SENSITIVE_CLINICS.has(raw.toLowerCase())) {
    return 'Special clinic';
  }
  if (!raw) return 'Clinic';
  // Keep short clinic codes uppercase (OPD); title-case longer names
  if (raw.length <= 4 && !raw.includes(' ') && !raw.includes('_')) return raw.toUpperCase();
  return raw
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function appointmentReminderBody({ clinic, scheduledAt, patientName }) {
  const when = scheduledAt
    ? new Date(scheduledAt).toLocaleString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'your appointment time';
  const who = patientName ? `${patientName}, ` : '';
  const clinicLabel = neutralClinicLabel(clinic);
  return `${who}reminder: ${clinicLabel} appointment at St Dominic on ${when}. Please arrive on time.`;
}
