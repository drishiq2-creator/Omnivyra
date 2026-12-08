import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * POST /api/meta/deauthorize — Meta "Deauthorize callback URL" (G-05, 2026-12-08).
 *
 * Meta calls this when a person removes the app. Body (form-encoded): signed_request,
 * HMAC-SHA256 over the payload with the Facebook app secret (resolved through the one
 * OAuth credential resolver). Verified in constant time, fail closed:
 *   - secret unset → 401; secret lookup failed → 503 (Meta retries);
 *   - bad or missing signature → 401; nothing is read or written.
 * On success the person's Meta connections are parked (metaUserDataService), 200.
 * Register in Meta: App settings → Advanced → Deauthorize callback URL:
 *   https://www.omnivyra.com/api/meta/deauthorize
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { getOAuthCredentialsForPlatform } from '../../../backend/auth/oauthCredentialResolver';
import { parseMetaSignedRequest, deauthorizeMetaUser, metaUserRef } from '../../../backend/services/metaUserDataService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  let secret: string | undefined;
  try {
    secret = (await getOAuthCredentialsForPlatform('facebook'))?.client_secret || undefined;
  } catch {
    console.error('[meta-deauthorize] app secret lookup failed');
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }
  const signed = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>).signed_request : undefined;
  const payload = parseMetaSignedRequest(signed, secret);
  if (!payload) return res.status(401).json({ error: 'Invalid signed_request' });
  try {
    const result = await deauthorizeMetaUser(payload.user_id);
    console.info('[meta-deauthorize] processed', { user_ref: metaUserRef(payload.user_id), ...result });
    return res.status(200).json({ success: true });
  } catch {
    console.error('[meta-deauthorize] failed', { user_ref: metaUserRef(payload.user_id) });
    return res.status(500).json({ error: 'Processing failed' });
  }
}

export default __createApiRoute(handler, { route: '/api/meta/deauthorize' });
