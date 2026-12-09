import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getCanonicalOAuthRedirectUri } from '../../../backend/auth/getCanonicalOAuthRedirectUri';
import { encodeOAuthState } from '../../../backend/auth/oauthState';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../backend/services/tpig/integrationGate';
import {
  THREADS_OAUTH_SCOPES,
  THREADS_STATE_PROVIDER,
  buildThreadsAuthorizeUrl,
  isUuid,
  resolveThreadsAppCredentials,
} from '../../../backend/services/threadsOAuthService';

/**
 * Threads OAuth start (TH-01). Real Threads authorization (threads.com/oauth/authorize)
 * with threads_* scopes; replaces deriving Threads from the Instagram/Facebook connect.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // ROUTE-AUTH-001: the signed state names the user and company the callback writes for, so
    // only an authenticated session may mint it, for itself and a company it belongs to.
    const { user } = await getSupabaseUserFromRequest(req);
    if (!user?.id) {
      return res.status(401).json({ error: 'Login session required — please log in and try again' });
    }
    const companyId = (req.query.companyId as string) || undefined;
    // CT G NB-5: a company id that is not a UUID is refused, never dropped.
    if (companyId !== undefined && !isUuid(companyId)) {
      return res.status(400).json({ error: 'Invalid company' });
    }
    if (companyId) {
      const access = await enforceCompanyAccess({ req, res, companyId });
      if (!access) return;
    }
    // TPIG: THE central integration-agreement gate, before the provider redirect.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/social-platforms', q),
      { organizationId: companyId, providerKey: 'social:threads', entryPoint: 'oauth:threads', requestedScopes: THREADS_OAUTH_SCOPES })) return;

    const resolved = await resolveThreadsAppCredentials();
    if (resolved.ok === false) {
      return res.redirect(`/social-platforms?error=${encodeURIComponent(
        `Threads not configured (${resolved.code}). Ask your Super Admin to add the Threads app credentials.`,
      )}`);
    }

    const returnTo = (req.query.returnTo as string) || '';
    const state = encodeOAuthState({ companyId, userId: user.id, returnTo, provider: THREADS_STATE_PROVIDER });
    const redirectUri = getCanonicalOAuthRedirectUri('threads', req);
    return res.redirect(buildThreadsAuthorizeUrl({ clientId: resolved.credentials.clientId, redirectUri, state }));
  } catch (error: any) {
    console.error('[Threads OAuth] initiation error:', String(error?.message ?? error).slice(0, 200));
    return res.status(500).json({ error: 'Threads connection could not start' });
  }
}

export default __createApiRoute(handler, { route: '/api/auth/threads' });
