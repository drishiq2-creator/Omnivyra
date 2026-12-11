import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * GET /api/rpa/auth/callback?session_token=...
 *
 * Convenience endpoint the login helper can hit after completing platform
 * login. Returns current registration status for the (organization_id,
 * platform) implied by the session_token. Does NOT accept storageState
 * here — that goes to /api/rpa/auth/save-session so the caller can hold
 * the blob in a secure context.
 *
 * Returns: { status: 'pending' | 'registered' | 'reauth_required', reauth_reason?, last_login_at?, expires_at?, account_tier? }
 * (reauth_reason: any RpaSessionReauthReason — e.g. 'legacy_plaintext', 'invalidated'
 *  (scrubbed by migration 20270315000010), 'expired', 'revoked'; all require a new login)
 * One row per provider account: 'registered' when ANY of the org's accounts on this
 * platform holds a usable session (accounts_connected counts them).
 * (account_tier is reported only when server-verified; never a client claim)
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { verifyRpaAuthToken } from '../../../../backend/services/rpaWorker/rpaAuthTokens';
import { supabase } from '../../../../backend/db/supabaseClient';
import { checkRpaSessionRow, RPA_SESSION_ANY_PURPOSE } from '../../../../backend/services/rpaWorker/rpaSessionStore';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const token = (req.query.session_token ?? req.query.token ?? '').toString().trim();
  if (!token) return res.status(400).json({ error: 'session_token required' });

  const verified = verifyRpaAuthToken(token);
  if (verified.ok !== true) {
    return res.status(401).json({ error: 'INVALID_SESSION_TOKEN', reason: verified.reason });
  }

  const { organization_id, platform } = verified.payload;

  try {
    // One row per provider account (migration 20270315000010). Only the envelope's
    // format / alg / ciphertext and the tier flag are projected; the stored value is
    // never returned and a legacy plaintext blob is never fetched.
    const { data, error } = await supabase
      .from('rpa_sessions')
      .select('provider_account_id, session_state, encryption_key_id, account_tier, last_login_at, expires_at, last_verified_at, ss_format:storage_state->>format, ss_alg:storage_state->>alg, ss_ciphertext:storage_state->>ciphertext, ss_tier_verified:storage_state->>account_tier_verified')
      .eq('organization_id', organization_id)
      .eq('platform', platform);
    if (error) {
      // A read failure is not "no session" (never answer pending on an error).
      return res.status(503).json({ error: 'SESSION_STATUS_UNAVAILABLE' });
    }

    type Row = {
      provider_account_id?: string | null;
      session_state?: string | null;
      encryption_key_id?: string | null;
      account_tier?: string | null;
      last_login_at?: string | null;
      expires_at?: string | null;
      last_verified_at?: string | null;
      ss_format?: string | null;
      ss_alg?: string | null;
      ss_ciphertext?: string | null;
      ss_tier_verified?: string | null;
    };
    const rows = (Array.isArray(data) ? data : []) as Row[];
    if (rows.length === 0) {
      return res.status(200).json({
        status: 'pending',
        organization_id,
        platform,
        instruction: 'POST storage_state to /api/rpa/auth/save-session with this session_token.',
      });
    }

    const verdicts = rows.map((r) => ({
      row: r,
      verdict: checkRpaSessionRow(
        {
          storage_state: { format: r.ss_format, alg: r.ss_alg, ciphertext: r.ss_ciphertext },
          expires_at: r.expires_at ?? null,
          session_state: r.session_state ?? null,
          encryption_key_id: r.encryption_key_id ?? null,
          provider_account_id: r.provider_account_id ?? null,
        },
        // C1: status only - a session sealed for any purpose counts as connected
        { organizationId: organization_id, platform, providerAccountId: r.provider_account_id ?? '', purpose: RPA_SESSION_ANY_PURPOSE },
      ),
    }));
    const live = verdicts.filter((v) => v.verdict.status === 'connected');
    const first = (live[0] ?? verdicts[0]).row;
    const firstVerdict = (live[0] ?? verdicts[0]).verdict;
    const tierVerified = live.length > 0 && first.ss_tier_verified === 'true';
    return res.status(200).json({
      status: live.length > 0 ? 'registered' : 'reauth_required',
      ...(firstVerdict.status === 'reauth_required' ? { reauth_reason: firstVerdict.reason } : {}),
      organization_id,
      platform,
      accounts_connected: live.length,
      account_tier: tierVerified ? first.account_tier ?? null : null,
      last_login_at: first.last_login_at ?? null,
      expires_at: first.expires_at ?? null,
      last_verified_at: first.last_verified_at ?? null,
    });
  } catch (err) {
    console.error('[rpa/auth/callback]', err);
    return res.status(500).json({ error: 'Callback failed' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/rpa/auth/callback' });
