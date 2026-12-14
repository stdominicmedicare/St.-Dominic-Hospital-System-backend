/**
 * Auth routes: profile, password change, login security hooks (Phase 5).
 * Public endpoints (no JWT): check-lock, failed-login.
 * Authenticated: me, change-password, login-success, logout, MFA (TOTP).
 */
import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { supabase } from '../config/supabase.js';
import { validatePassword } from '../utils/passwordPolicy.js';
import {
  checkLoginAllowed,
  recordFailedLogin,
  recordSuccessfulLogin,
  recordLogout,
  MAX_FAILED_LOGINS,
  LOCKOUT_MINUTES,
} from '../services/loginSecurityService.js';
import {
  createUserSupabase,
  getBearerToken,
  isSupabaseMfaEnabled,
} from '../utils/userSupabase.js';
import * as p5c from '../controllers/phase5Cdef.controller.js';

const router = Router();

/** GET /api/auth/security-policy — public summary of login rules (for login page). */
router.get('/security-policy', (_req, res) => {
  res.json({
    max_failed_logins: MAX_FAILED_LOGINS,
    lockout_minutes: LOCKOUT_MINUTES,
    idle_logout_minutes: 15,
    https_required_in_production: true,
  });
});

/** REQ-100/101 — public patient portal activation + OTP (synthetic SMS in response). */
router.post('/portal/activate', p5c.portalActivate);
router.post('/portal/otp/request', p5c.portalOtpRequest);
router.post('/portal/otp/verify', p5c.portalOtpVerify);

/**
 * POST /api/auth/check-lock — public pre-check before Supabase sign-in.
 * Body: { email }
 */
router.post('/check-lock', async (req, res) => {
  try {
    const email = req.body?.email;
    const result = await checkLoginAllowed(email);
    if (!result.ok) {
      return res.status(403).json({
        error: result.error,
        code: result.code,
        locked_until: result.locked_until || null,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/failed-login — public; increments counter + audit + lock after 5.
 * Body: { email, reason? }
 */
router.post('/failed-login', async (req, res) => {
  try {
    const email = req.body?.email;
    if (!email) return res.status(400).json({ error: 'email is required' });
    const pre = await checkLoginAllowed(email);
    if (!pre.ok && pre.code === 'ACCOUNT_LOCKED') {
      await recordFailedLogin({
        email,
        req,
        reason: 'Attempt while locked',
      });
      return res.status(403).json({
        error: pre.error,
        code: pre.code,
        locked_until: pre.locked_until,
      });
    }
    if (!pre.ok && pre.code === 'ACCOUNT_DEACTIVATED') {
      return res.status(403).json({ error: pre.error, code: pre.code });
    }
    const result = await recordFailedLogin({
      email,
      req,
      reason: req.body?.reason || 'Invalid login credentials',
    });
    if (result.locked) {
      return res.status(403).json({
        error: `Account locked after ${MAX_FAILED_LOGINS} failed logins for ${LOCKOUT_MINUTES} minutes.`,
        code: 'ACCOUNT_LOCKED',
        locked_until: result.locked_until,
        failed_count: result.failed_count,
      });
    }
    res.json({
      ok: true,
      failed_count: result.failed_count,
      remaining_attempts: result.remaining_attempts,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Authenticated routes below ----
router.use(authMiddleware);

/** GET /api/auth/me – current user's profile. */
router.get('/me', (req, res) => {
  res.json(req.profile || {});
});

/**
 * POST /api/auth/change-password – authenticated user sets a new password.
 * Clears require_password_change and refreshes password_changed_at.
 */
router.post('/change-password', async (req, res) => {
  try {
    const { password } = req.body || {};
    const check = validatePassword(password);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const { error } = await supabase.auth.admin.updateUserById(req.user.id, { password });
    if (error) return res.status(400).json({ error: error.message });

    const now = new Date().toISOString();
    await supabase
      .from('profiles')
      .update({
        password_changed_at: now,
        require_password_change: false,
        updated_at: now,
      })
      .eq('id', req.user.id);

    res.json({
      message: 'Password updated',
      password_changed_at: now,
      require_password_change: false,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/login-success — reset lockout counters + write login audit.
 */
router.post('/login-success', async (req, res) => {
  try {
    const result = await recordSuccessfulLogin({
      userId: req.user.id,
      email: req.user.email,
      role: req.role,
      req,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/logout — audit logout (idle | manual).
 */
router.post('/logout', async (req, res) => {
  try {
    await recordLogout({
      userId: req.user.id,
      email: req.user.email,
      role: req.role,
      req,
      reason: req.body?.reason || 'manual',
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function mfaNotConfigured(res, required) {
  return res.status(503).json({
    error: 'Supabase TOTP MFA is not enabled. Set ENABLE_SUPABASE_MFA=true after enabling MFA in the Supabase dashboard.',
    code: 'MFA_NOT_CONFIGURED',
    mfa_required: required,
  });
}

/** GET /api/auth/mfa/status */
router.get('/mfa/status', async (req, res) => {
  const required = Boolean(req.profile?.mfa_required);
  const providerConfigured = isSupabaseMfaEnabled();
  let factors = [];
  if (providerConfigured) {
    try {
      const token = getBearerToken(req);
      const userClient = createUserSupabase(token);
      const listed = await userClient.auth.mfa.listFactors();
      if (!listed.error) {
        factors = [
          ...(listed.data?.totp || []).map((f) => ({
            id: f.id,
            friendly_name: f.friendly_name,
            factor_type: f.factor_type || 'totp',
            status: f.status,
          })),
          ...(listed.data?.all || [])
            .filter((f) => f.factor_type === 'totp' && !(listed.data?.totp || []).some((t) => t.id === f.id))
            .map((f) => ({
              id: f.id,
              friendly_name: f.friendly_name,
              factor_type: f.factor_type,
              status: f.status,
            })),
        ];
      }
    } catch {
      /* list optional */
    }
  }
  const verified = factors.some((f) => f.status === 'verified');
  res.json({
    mfa_required: required,
    mfa_ok: Boolean(req.profile?.mfa_ok),
    aal: req.aal || 'aal1',
    provider: 'supabase_totp',
    provider_configured: providerConfigured,
    enforcement: process.env.ENABLE_MFA_ENFORCEMENT === 'true',
    factors,
    enrolled: verified,
    note: providerConfigured
      ? 'Use authenticator app (TOTP). Set ENABLE_MFA_ENFORCEMENT=true after Admin enrolls.'
      : 'Enable TOTP in Supabase Auth, then set ENABLE_SUPABASE_MFA=true.',
  });
});

/** GET /api/auth/mfa/factors — list TOTP factors for current user. */
router.get('/mfa/factors', async (req, res) => {
  if (!isSupabaseMfaEnabled()) return mfaNotConfigured(res, Boolean(req.profile?.mfa_required));
  try {
    const userClient = createUserSupabase(getBearerToken(req));
    const { data, error } = await userClient.auth.mfa.listFactors();
    if (error) return res.status(400).json({ error: error.message, code: 'MFA_LIST_FAILED' });
    res.json({
      totp: data?.totp || [],
      all: data?.all || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/mfa/enroll — start TOTP enrollment.
 * Body: { friendly_name? }
 */
router.post('/mfa/enroll', async (req, res) => {
  if (!isSupabaseMfaEnabled()) return mfaNotConfigured(res, Boolean(req.profile?.mfa_required));
  try {
    const userClient = createUserSupabase(getBearerToken(req));
    const { data, error } = await userClient.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: req.body?.friendly_name || 'Authenticator',
    });
    if (error) return res.status(400).json({ error: error.message, code: 'MFA_ENROLL_FAILED' });
    res.json({
      id: data?.id,
      type: data?.type || 'totp',
      totp: {
        qr_code: data?.totp?.qr_code,
        secret: data?.totp?.secret,
        uri: data?.totp?.uri,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/mfa/challenge — create challenge for a verified (or pending) factor.
 * Body: { factor_id }
 */
router.post('/mfa/challenge', async (req, res) => {
  if (!isSupabaseMfaEnabled()) return mfaNotConfigured(res, Boolean(req.profile?.mfa_required));
  try {
    let factorId = req.body?.factor_id;
    const userClient = createUserSupabase(getBearerToken(req));
    if (!factorId) {
      const listed = await userClient.auth.mfa.listFactors();
      if (listed.error) {
        return res.status(400).json({ error: listed.error.message, code: 'MFA_LIST_FAILED' });
      }
      const totp = listed.data?.totp || [];
      const pick = totp.find((f) => f.status === 'verified') || totp[0] || (listed.data?.all || []).find((f) => f.factor_type === 'totp');
      factorId = pick?.id;
    }
    if (!factorId) {
      return res.status(400).json({
        error: 'No TOTP factor found. Enroll an authenticator first.',
        code: 'MFA_NO_FACTOR',
      });
    }
    const { data, error } = await userClient.auth.mfa.challenge({ factorId });
    if (error) return res.status(400).json({ error: error.message, code: 'MFA_CHALLENGE_FAILED' });
    res.json({
      id: data?.id,
      factor_id: factorId,
      expires_at: data?.expires_at,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/auth/mfa/verify — verify enroll or login challenge.
 * Body: { factor_id, challenge_id, code }
 * Returns refreshed session tokens when Supabase upgrades AAL.
 */
router.post('/mfa/verify', async (req, res) => {
  if (!isSupabaseMfaEnabled()) return mfaNotConfigured(res, Boolean(req.profile?.mfa_required));
  try {
    const { factor_id: factorId, challenge_id: challengeId, code } = req.body || {};
    if (!factorId || !challengeId || !code) {
      return res.status(400).json({
        error: 'factor_id, challenge_id, and code are required',
        code: 'MFA_VERIFY_INVALID',
      });
    }
    const userClient = createUserSupabase(getBearerToken(req));
    const { data, error } = await userClient.auth.mfa.verify({
      factorId,
      challengeId,
      code: String(code).trim(),
    });
    if (error) return res.status(400).json({ error: error.message, code: 'MFA_VERIFY_FAILED' });
    const session = data;
    res.json({
      ok: true,
      access_token: session?.access_token || null,
      refresh_token: session?.refresh_token || null,
      expires_in: session?.expires_in || null,
      aal: session?.access_token ? undefined : req.aal,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
