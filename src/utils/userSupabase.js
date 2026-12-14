/**
 * Supabase client scoped to the caller's access token (needed for auth.mfa.*).
 */
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || '';

export function createUserSupabase(accessToken) {
  if (!accessToken) throw new Error('access token required');
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function getBearerToken(req) {
  const authHeader = req.headers.authorization;
  return authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
}

export function isSupabaseMfaEnabled() {
  return process.env.ENABLE_SUPABASE_MFA === 'true';
}
