import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getBaseUrl } from '../../../../backend/auth/getBaseUrl';
import { encodeOAuthState } from '../../../../backend/auth/oauthState';
import { getOAuthCredentialsForPlatform } from '../../../../backend/auth/oauthCredentialResolver';
import { getSupabaseUserFromRequest } from '../../../../backend/services/supabaseAuthService';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../backend/services/tpig/integrationGate';

/** The scopes this route requests (also the scopes the TPIG gate checks against the accepted agreement). */
const PINTEREST_SCOPES: readonly string[] = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'];

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // ROUTE-AUTH-001: the signed state names the user and company the callback
    // will write the connection for, so only an authenticated session may mint
    // it — for itself, and only for a company it is an active member of. The
    // client-supplied ?userId= is ignored.
    const { user } = await getSupabaseUserFromRequest(req);
    if (!user?.id) {
      return res.status(401).json({ error: 'Login session required — please log in and try again' });
    }
    const companyId = (req.query.companyId as string) || undefined;
    if (companyId) {
      const access = await enforceCompanyAccess({ req, res, companyId });
      if (!access) return;
    }
    // TPIG (Phase B, WS-C): THE central integration-agreement gate, before the provider redirect. Mode 'off' (default)
    // returns before any read; 'enforce' redirects back (code INTEGRATION_AGREEMENT_*) and the provider is never contacted.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/social-platforms', q),
      { organizationId: companyId, providerKey: 'social:pinterest', entryPoint: 'oauth:pinterest', requestedScopes: PINTEREST_SCOPES })) return;

    const credentials = await getOAuthCredentialsForPlatform('pinterest');
    if (!credentials?.client_id) {
      return res.status(400).json({ error: 'Pinterest OAuth not configured — ask your Super Admin to add credentials.' });
    }

    const returnTo = (req.query.returnTo as string) || '';
    const state = encodeOAuthState({ companyId, userId: user.id, returnTo });

    const params = new URLSearchParams({
      client_id: credentials.client_id,
      redirect_uri: `${getBaseUrl(req)}/api/auth/pinterest/callback`,
      scope: PINTEREST_SCOPES.join(','),
      response_type: 'code',
      state,
    });

    res.redirect(`https://www.pinterest.com/oauth/?${params.toString()}`);
  } catch (error: any) {
    console.error('Pinterest OAuth initiation error:', error);
    res.status(500).json({ error: error.message });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/auth/pinterest' });
