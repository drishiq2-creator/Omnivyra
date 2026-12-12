import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getBaseUrl } from '../../../backend/auth/getBaseUrl';
import { encodeOAuthState } from '../../../backend/auth/oauthState';
import { getOAuthCredentialsForPlatform } from '../../../backend/auth/oauthCredentialResolver';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../backend/services/tpig/integrationGate';

/** The scopes this route requests (also the scopes the TPIG gate checks against the accepted agreements). */
const INSTAGRAM_SCOPES: readonly string[] = [
  'pages_show_list',
  'pages_read_engagement',
  'instagram_basic',
  // Reading and replying to comments on the account's media (Engagement Command
  // Center). Requested here so ONE Instagram connect covers publishing AND
  // comments; before, only the community-AI connector asked for it.
  'instagram_manage_comments',
  'instagram_manage_insights',
  'instagram_content_publish',
  'business_management',
];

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
    // TPIG (Phase B, WS-C): THE central integration-agreement gate, before the provider redirect. The Instagram
    // callback ALWAYS also establishes a Threads connection (storeThreadsConnection + derivation), so both provider
    // agreements are required here. Mode 'off' (default) returns before any read.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/social-platforms', q),
      { organizationId: companyId, providerKey: 'social:instagram', entryPoint: 'oauth:instagram', requestedScopes: INSTAGRAM_SCOPES },
      { organizationId: companyId, providerKey: 'social:threads', entryPoint: 'oauth:threads', requestedScopes: INSTAGRAM_SCOPES })) return;

    const credentials = await getOAuthCredentialsForPlatform('instagram');
    if (!credentials?.client_id) {
      return res.status(400).json({ error: 'Instagram OAuth not configured — ask your Super Admin to add credentials.' });
    }

    const returnTo = (req.query.returnTo as string) || '';
    const state = encodeOAuthState({ companyId, userId: user.id, returnTo });

    const params = new URLSearchParams({
      client_id: credentials.client_id,
      redirect_uri: `${getBaseUrl(req)}/api/auth/instagram/callback`,
      // business_management is required when the Facebook Page is owned by a
      // Business Portfolio (Meta Business Suite). Without it, /me/accounts
      // returns empty even when the user is a Page admin, and the callback
      // throws "No Instagram Business account found".
      scope: INSTAGRAM_SCOPES.join(','),
      response_type: 'code',
      state,
    });

    res.redirect(`https://www.facebook.com/v22.0/dialog/oauth?${params.toString()}`);

  } catch (error: any) {
    console.error('Instagram OAuth initiation error:', error);
    res.status(500).json({ error: error.message });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/auth/instagram' });
