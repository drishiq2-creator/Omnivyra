import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getSupabaseUserFromRequest } from '../../../../backend/services/supabaseAuthService';
import { getCanonicalOAuthRedirectUri } from '../../../../backend/auth/getCanonicalOAuthRedirectUri';
import { decodeOAuthState } from '../../../../backend/auth/oauthState';
import { logOAuthEvent, safeHost, type OAuthFailurePoint } from '../../../../backend/auth/oauthTelemetry';
import { assertTenantAccess } from '../../../../backend/security/TenantGuard';
import { appendQuery, redirectIfNoIntegrationAgreement, redirectTpigRefusal } from '../../../../backend/services/tpig/integrationGate';
import {
  THREADS_STATE_PROVIDER,
  ThreadsOAuthError,
  completeThreadsConnection,
  isUuid,
  persistThreadsConnection,
  resolveThreadsAppCredentials,
} from '../../../../backend/services/threadsOAuthService';

/**
 * Threads OAuth callback (TH-01). Order: state + session + tenant checks -> TPIG gate ->
 * Threads app credentials -> code exchange -> long-lived token -> granted-scope
 * verification (debug_token) -> profile -> persist. Nothing is saved unless every step
 * succeeds. No token, code or secret is logged or put in a redirect.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, state, error } = req.query;
  const decoded = decodeOAuthState(state as string);
  const errDest = decoded.returnTo && decoded.returnTo.startsWith('/') ? decoded.returnTo : '/social-platforms';
  const fail = (msg: string) => res.redirect(`${errDest}${errDest.includes('?') ? '&' : '?'}error=${encodeURIComponent(msg)}`);
  const callbackHost = safeHost(getCanonicalOAuthRedirectUri('threads', req));
  const failure = (failure_point: OAuthFailurePoint, failure_detail?: string) =>
    logOAuthEvent({ event: 'oauth_failure', provider: 'threads', callback_host: callbackHost, company_id: decoded.companyId ?? null, failure_point, ...(failure_detail ? { failure_detail } : {}) });

  logOAuthEvent({
    event: 'oauth_callback_received',
    provider: 'threads',
    callback_host: callbackHost,
    company_id: decoded.companyId ?? null,
    state_user_id: decoded.userId ?? null,
    state_valid: decoded.valid === true,
    state_flow: decoded.flow ?? null,
  });

  if (error) {
    failure('provider_error', String(error).slice(0, 60));
    return fail(error === 'access_denied' ? 'Threads connection was cancelled' : `Threads error: ${String(error).slice(0, 60)}`);
  }
  if (!code || typeof code !== 'string') {
    failure('missing_code');
    return fail('No authorization code received');
  }
  if (!decoded.valid) {
    failure('invalid_oauth_state', decoded.reason ?? 'state signature invalid');
    return res.status(401).json({ error: 'invalid_oauth_state' });
  }
  // CT G NB-4: the start route always signs the user and the provider into the state; a state
  // without either (or minted by another provider's flow) is refused. Single-use state is a
  // repo-wide gap, not handled here.
  if (!decoded.userId || decoded.provider !== THREADS_STATE_PROVIDER) {
    failure('invalid_oauth_state', !decoded.userId ? 'state has no user' : 'state is for another provider');
    return res.status(401).json({ error: 'invalid_oauth_state' });
  }
  // CT G NB-5: a company id that is not a UUID is refused, never saved as "no company".
  if (decoded.companyId !== undefined && !isUuid(decoded.companyId)) {
    failure('invalid_oauth_state', 'company id is not a UUID');
    return res.status(401).json({ error: 'invalid_oauth_state' });
  }

  try {
    // ROUTE-AUTH-001: written for the SESSION user only, in a company that user belongs to.
    const { user: sessionUser } = await getSupabaseUserFromRequest(req);
    if (!sessionUser?.id) {
      failure('unauthorized', 'no session');
      return fail('Login session required — please log in and try again');
    }
    if (decoded.userId !== sessionUser.id) {
      failure('invalid_oauth_state', 'state user does not match session user');
      return fail('This connection was started by a different user — please try again');
    }
    const companyId = decoded.companyId || null;
    if (companyId) {
      const tenant = await assertTenantAccess({ userId: sessionUser.id, organizationId: companyId });
      if (tenant.ok !== true) {
        failure('unauthorized', 'company access denied');
        return fail('You do not have access to this company');
      }
    }
    // TPIG: THE central gate for the server-verified company, BEFORE the token exchange and any write.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery(errDest, q),
      { organizationId: companyId ?? undefined, providerKey: 'social:threads', entryPoint: 'oauth:threads' })) return;

    const resolved = await resolveThreadsAppCredentials();
    if (resolved.ok === false) {
      failure('callback_exception', resolved.code);
      return fail(`Threads not configured (${resolved.code}). Ask your Super Admin to add the Threads app credentials.`);
    }

    const connection = await completeThreadsConnection({
      code,
      redirectUri: getCanonicalOAuthRedirectUri('threads', req),
      credentials: resolved.credentials,
    });
    await persistThreadsConnection({ userId: sessionUser.id, companyId, connection });

    logOAuthEvent({ event: 'oauth_success', provider: 'threads', callback_host: callbackHost, company_id: companyId });
    const dest = decoded.returnTo && decoded.returnTo.startsWith('/') ? decoded.returnTo : '/social-platforms';
    const label = connection.username ? `@${connection.username}` : 'Threads';
    return res.redirect(`${dest}${dest.includes('?') ? '&' : '?'}connected=threads&account=${encodeURIComponent(label)}&success=true`);
  } catch (e: any) {
    // The persistence backstop (persistThreadsConnection) refused after the gate above passed (acceptance revoked or
    // unreadable mid-flow): the SAME agreement answer as the gate above, never a generic failure. Nothing was saved.
    if (redirectTpigRefusal(res, (q) => appendQuery(errDest, q), e)) return;
    const codeName = e instanceof ThreadsOAuthError ? e.code : 'THREADS_CALLBACK_FAILED';
    failure(codeName === 'THREADS_ACCOUNT_SAVE_FAILED' ? 'persistence_failed' : codeName.startsWith('THREADS_CODE_EXCHANGE') || codeName.startsWith('THREADS_LONG_LIVED') ? 'token_exchange_failed' : 'callback_exception', codeName);
    console.error('[Threads OAuth] callback failed:', codeName);
    return fail(e instanceof ThreadsOAuthError ? e.message : 'Threads connection failed');
  }
}

export default __createApiRoute(handler, { route: '/api/auth/threads/callback' });
