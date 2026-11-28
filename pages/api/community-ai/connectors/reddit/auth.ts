import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireManageConnectors, getCommunityAiConnectorCallbackUrl, mintConnectorOAuthState } from '../utils';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../../backend/services/tpig/integrationGate';
import { getOAuthCredentialsForPlatform } from '../../../../../backend/auth/oauthCredentialResolver';

/** The scopes this connector requests (also the scopes the TPIG gate checks). */
const REDDIT_CONNECTOR_SCOPES: readonly string[] = ['identity', 'read', 'submit', 'vote', 'subscribe'];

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
  // agreement AND the social account agreement (its callback also writes the social account (dualWriteSocialAccount)). Mode 'off' (default) returns before any read.
  if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/community-ai/connectors', q),
    { organizationId, providerKey: 'community:reddit', entryPoint: 'community:reddit', requestedScopes: REDDIT_CONNECTOR_SCOPES },
    { organizationId, providerKey: 'social:reddit', entryPoint: 'oauth:reddit', requestedScopes: REDDIT_CONNECTOR_SCOPES })) return;

  const credentials = await getOAuthCredentialsForPlatform('reddit');
  const clientId = credentials?.client_id;
  if (!clientId) {
    return res.status(500).json({ error: 'Reddit OAuth is not configured. Super Admin must configure platform_oauth_configs or env vars.' });
  }

  const redirectUri = getCommunityAiConnectorCallbackUrl('reddit', req);
  // SEC91-B5: HMAC-signed state (company + tenant + session user, 10-min TTL, validated
  // same-origin redirect) instead of unsigned base64 JSON.
  const state = mintConnectorOAuthState({
    organizationId,
    userId: access.userId,
    redirect: req.query.redirect,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    state,
    redirect_uri: redirectUri,
    duration: 'permanent',
    scope: REDDIT_CONNECTOR_SCOPES.join(' '),
  });

  const oauthUrl = `https://www.reddit.com/api/v1/authorize?${params.toString()}`;
  return res.redirect(oauthUrl);
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/community-ai/connectors/reddit/auth' });
