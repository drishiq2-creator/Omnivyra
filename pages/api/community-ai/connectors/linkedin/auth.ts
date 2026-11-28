import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireManageConnectors } from '../utils';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../../backend/services/tpig/integrationGate';
import { getOAuthCredentialsForPlatform } from '../../../../../backend/auth/oauthCredentialResolver';
import { encodeOAuthState } from '../../../../../backend/auth/oauthState';
import { getCanonicalOAuthRedirectUri } from '../../../../../backend/auth/getCanonicalOAuthRedirectUri';

/** The scopes this connector requests (also the scopes the TPIG gate checks). */
const LINKEDIN_CONNECTOR_SCOPES: readonly string[] = ['openid', 'profile', 'email', 'w_member_social'];

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const tenantId = typeof req.query.tenant_id === 'string' ? req.query.tenant_id : '';
  const organizationId =
    typeof req.query.organization_id === 'string' ? req.query.organization_id : '';
  if (!tenantId || !organizationId || tenantId !== organizationId) {
    return res.status(400).json({ error: 'tenant_id and organization_id are required' });
  }

  const access = await requireManageConnectors(req, res, organizationId);
  if (!access) return;
  // TPIG (Phase B, WS-C): THE central integration-agreement gate, before the provider redirect: the connector's own
  // agreement AND the social account agreement (it finishes on /api/auth/linkedin/callback, which also writes the social account). Mode 'off' (default) returns before any read.
  if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/community-ai/connectors', q),
    { organizationId, providerKey: 'community:linkedin', entryPoint: 'community:linkedin', requestedScopes: LINKEDIN_CONNECTOR_SCOPES },
    { organizationId, providerKey: 'social:linkedin', entryPoint: 'oauth:linkedin', requestedScopes: LINKEDIN_CONNECTOR_SCOPES })) return;

  const credentials = await getOAuthCredentialsForPlatform('linkedin');
  const clientId = credentials?.client_id;
  if (!clientId) {
    return res.status(500).json({ error: 'LinkedIn OAuth not configured. Super Admin must configure platform_oauth_configs or env vars.' });
  }

  // The connector flow finishes on the shared /api/auth/linkedin/callback, which
  // exchanges the code with getCanonicalOAuthRedirectUri('linkedin', req). Use the
  // same builder so the two values always match. SEC91-W2B-2: in production that is
  // the configured canonical app URL; request Host / X-Forwarded-Host are ignored.
  const redirectUri = getCanonicalOAuthRedirectUri('linkedin', req);

  const redirectTo =
    typeof req.query.redirect === 'string' ? req.query.redirect : '/community-ai/connectors';

  // Embed flow marker + tenant context so the shared callback knows to also
  // save to community_ai_platform_tokens and redirect to the connectors page.
  const state = encodeOAuthState({
    companyId: organizationId,
    userId: access.userId,
    tenantId: organizationId,
    flow: 'community-ai',
    returnTo: redirectTo,
  });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: LINKEDIN_CONNECTOR_SCOPES.join(' '),
    state,
  });

  const oauthUrl = `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
  return res.redirect(oauthUrl);
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/community-ai/connectors/linkedin/auth' });
