import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getBaseUrl } from '../../../../backend/auth/getBaseUrl';
import { encodeOAuthState } from '../../../../backend/auth/oauthState';
import { getOAuthCredentialsForPlatform } from '../../../../backend/auth/oauthCredentialResolver';
import { getSupabaseUserFromRequest } from '../../../../backend/services/supabaseAuthService';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../backend/services/tpig/integrationGate';

/** The scopes this route requests (also the scopes the TPIG gate checks against the accepted agreement). */
const FACEBOOK_SCOPES: readonly string[] = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_manage_engagement', 'business_management', 'public_profile'];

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
      { organizationId: companyId, providerKey: 'social:facebook', entryPoint: 'oauth:facebook', requestedScopes: FACEBOOK_SCOPES })) return;

    const credentials = await getOAuthCredentialsForPlatform('facebook');
    if (!credentials?.client_id) {
      return res.status(400).json({ error: 'Facebook OAuth not configured — ask your Super Admin to add credentials.' });
    }

    const returnTo = (req.query.returnTo as string) || '';
    const state = encodeOAuthState({ companyId, userId: user.id, returnTo });

    const params = new URLSearchParams({
      client_id: credentials.client_id,
      redirect_uri: `${getBaseUrl(req)}/api/auth/facebook/callback`,
      // Facebook-only scopes. Instagram-specific scopes (instagram_basic,
      // instagram_content_publish, instagram_manage_insights, etc.) MUST
      // NOT appear here — Meta rejects the consent dialog with "Invalid
      // Scopes" when Instagram products aren't fully provisioned on the
      // app, and we want clean separation regardless. Instagram is
      // connected through /api/auth/instagram or /api/community-ai/
      // connectors/instagram/auth, each of which requests its own scope set.
      //
      // business_management is required when Pages are owned by a Business
      // Portfolio — without it, /me/accounts returns empty for Business-
      // owned Pages even when the OAuth user is admin.
      scope: FACEBOOK_SCOPES.join(','),
      response_type: 'code',
      state,
    });

    res.redirect(`https://www.facebook.com/v22.0/dialog/oauth?${params.toString()}`);
  } catch (error: any) {
    console.error('Facebook OAuth initiation error:', error);
    res.status(500).json({ error: error.message });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/auth/facebook' });
