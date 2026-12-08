import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * POST /api/meta/data-deletion — Meta "Data Deletion Request callback URL" (G-05, 2026-12-08).
 *
 * Meta calls this when a person asks for their data to be deleted. Body (form-encoded):
 * signed_request, verified exactly as /api/meta/deauthorize (constant time, fail closed:
 * secret unset → 401, lookup failed → 503, bad signature → 401, nothing touched).
 * The deletion (metaUserDataService.deleteMetaUserData: the four tables listed there) runs
 * BEFORE answering; it is idempotent. Meta requires the answer:
 *   { "url": "<status page>", "confirmation_code": "<code>" }
 * A failure answers 500 and issues no code (Meta retries).
 * Register in Meta: App settings → Basic → Data deletion → "Data deletion callback URL":
 *   https://www.omnivyra.com/api/meta/data-deletion
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { getOAuthCredentialsForPlatform } from '../../../backend/auth/oauthCredentialResolver';
import {
  parseMetaSignedRequest,
  deleteMetaUserData,
  issueDeletionConfirmationCode,
  metaUserRef,
} from '../../../backend/services/metaUserDataService';
import { getCanonicalAppUrl } from '../../../backend/config/getCanonicalAppUrl';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  let secret: string | undefined;
  try {
    secret = (await getOAuthCredentialsForPlatform('facebook'))?.client_secret || undefined;
  } catch {
    console.error('[meta-data-deletion] app secret lookup failed');
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }
  const signed = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>).signed_request : undefined;
  const payload = parseMetaSignedRequest(signed, secret);
  if (!payload || !secret) return res.status(401).json({ error: 'Invalid signed_request' });
  try {
    const result = await deleteMetaUserData(payload.user_id);
    const code = issueDeletionConfirmationCode(secret);
    console.info('[meta-data-deletion] completed', { user_ref: metaUserRef(payload.user_id), ...result });
    return res.status(200).json({
      url: `${getCanonicalAppUrl()}/api/meta/data-deletion-status?code=${encodeURIComponent(code)}`,
      confirmation_code: code,
    });
  } catch {
    console.error('[meta-data-deletion] failed', { user_ref: metaUserRef(payload.user_id) });
    return res.status(500).json({ error: 'Processing failed' });
  }
}

export default __createApiRoute(handler, { route: '/api/meta/data-deletion' });
