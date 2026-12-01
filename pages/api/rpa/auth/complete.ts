import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * POST /api/rpa/auth/complete
 *
 * Zero-manual-step session registration. The Chrome extension (or a
 * first-party desktop helper) captures cookies + localStorage after the
 * user completes platform login and POSTs the raw payload here. The
 * server converts it to a Playwright storageState and persists via
 * rpaSessionStore. No manual JSON export required.
 *
 * Body:
 *   {
 *     session_token: string,                       // from /api/rpa/auth/start
 *     capture: {
 *       cookies: Array<chrome.cookies.Cookie | {...}>,
 *       origins?: Array<{ origin, localStorage: [{name,value}] }>
 *     },
 *     account_tier?: 'business' | 'creator' | 'personal' | null,
 *     expires_at?: ISO string
 *   }
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { RPA_LOGIN_DISABLED, rejectRpaLogin } from '../../../../backend/services/rpaWorker/rpaLoginBlock';

import { verifyRpaAuthToken } from '../../../../backend/services/rpaWorker/rpaAuthTokens';
import { saveRpaSession } from '../../../../backend/services/rpaWorker/rpaSessionStore';
import {
  isRpaSessionBindingRefusal,
  RPA_SESSION_BINDING_ADMIN_ROLES,
  RPA_SESSION_BINDING_HTTP_STATUS,
} from '../../../../backend/services/rpaWorker/rpaSessionBinding';
import { getUserRole } from '../../../../backend/services/rbacService';
import { resolveLoginProviderAccount, RPA_LOGIN_ACCOUNT_HTTP_STATUS } from '../../../../backend/services/rpaWorker/rpaLoginAccount';

import { importSessionCapture } from '../../../../backend/services/rpaWorker/rpaSessionImporter';

type Body = {
  session_token?: string;
  capture?: { cookies?: unknown; origins?: unknown };
  account_tier?: string | null;
  expires_at?: string | null;
  /** Provider account the session belongs to (rpa_sessions key, 20270315000010). */
  provider_account_id?: string | null;
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Owner decision #17 (2026-11-10): RPA logins are disabled before anything else runs.
  if (RPA_LOGIN_DISABLED) return rejectRpaLogin(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = (req.body || {}) as Body;
    const token = (body.session_token ?? '').toString();
    const capture = body.capture;

    if (!token) return res.status(400).json({ error: 'session_token required' });
    if (!capture || typeof capture !== 'object') {
      return res.status(400).json({ error: 'capture object required' });
    }
    const cookies = (capture as { cookies?: unknown }).cookies;
    if (!Array.isArray(cookies) || cookies.length === 0) {
      return res.status(400).json({ error: 'capture.cookies must be a non-empty array' });
    }

    const verified = verifyRpaAuthToken(token);
    if (verified.ok !== true) {
      return res.status(401).json({ error: 'INVALID_SESSION_TOKEN', reason: verified.reason });
    }

    const { organization_id, platform } = verified.payload;
    const storageState = importSessionCapture({
      cookies: cookies as any,
      origins: Array.isArray((capture as { origins?: unknown }).origins)
        ? ((capture as { origins?: unknown }).origins as any)
        : [],
    });

    if (!storageState.cookies || storageState.cookies.length === 0) {
      return res.status(400).json({ error: 'capture yielded zero valid cookies' });
    }

    // Workstream B (activation prerequisite 1): the account is the SERVER's where a server-side source exists
    // (LinkedIn: the user's bound member; a differing client claim is refused). Other platforms have no server-side
    // source yet: the client claim is used and is NOT verified (rpaLoginAccount.ts; the worker refuses to use a
    // restored session it cannot verify). The store still refuses an account bound to another organization, and
    // another user's binding unless the caller is an org admin (rpaSessionBinding).
    const account = await resolveLoginProviderAccount({
      organizationId: organization_id, platform, userId: verified.payload.user_id ?? null, claimed: body.provider_account_id,
    });
    if (account.ok === false) return res.status(RPA_LOGIN_ACCOUNT_HTTP_STATUS[account.code]).json({ error: account.code });
    const providerAccountId = account.providerAccountId;
    const actorUserId = verified.payload.user_id ?? null;
    const actorRole = actorUserId ? await getUserRole(actorUserId, organization_id).catch(() => ({ role: null })) : { role: null };
    const actor = {
      actorUserId,
      actorIsAdmin: RPA_SESSION_BINDING_ADMIN_ROLES.has(String(actorRole?.role ?? '')),
      source: 'rpa_auth_complete',
    };

    await saveRpaSession({ organizationId: organization_id, platform, providerAccountId }, storageState, {
      account_tier: body.account_tier != null ? String(body.account_tier) : null,
      last_login_at: new Date().toISOString(),
      expires_at: body.expires_at ?? null,
      // Saving verifies nothing about the session itself: only a real verifier may stamp last_verified_at.
      last_verified_at: null,
    }, actor);

    return res.status(200).json({
      success: true,
      organization_id,
      platform,
      cookie_count: storageState.cookies.length,
      origin_count: (storageState.origins ?? []).length,
      account_tier: body.account_tier ?? null,
    });
  } catch (err) {
    const code = (err as Error)?.message;
    if (isRpaSessionBindingRefusal(code)) return res.status(RPA_SESSION_BINDING_HTTP_STATUS[code]).json({ error: code });
    console.error('[rpa/auth/complete]', err);
    return res.status(500).json({ error: (err as Error)?.message || 'Failed to complete RPA auth' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/rpa/auth/complete' });
