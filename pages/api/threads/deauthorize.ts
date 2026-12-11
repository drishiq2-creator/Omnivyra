import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * POST /api/threads/deauthorize — Threads use case "Deauthorize callback URL" (TH-01).
 *
 * Meta calls this when a person removes the app from Threads. Body (form-encoded):
 * signed_request, HMAC-SHA256 under the THREADS app secret (read even when the
 * integration is disabled: privacy callbacks are always on). Fail closed, before any
 * read or write: secret not configured / lookup failed -> 503 (Meta retries; the request
 * is not lost), bad/missing/stale signature -> 401.
 * On success the person's Threads accounts are parked (threadsUserDataService), 200.
 * Register in Meta: Use cases -> Threads -> Settings -> Deauthorize callback URL:
 *   https://www.omnivyra.com/api/threads/deauthorize
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  getThreadsAppSecretForPrivacyCallback,
  parseThreadsSignedRequest,
  deauthorizeThreadsUser,
  threadsUserRef,
} from '../../../backend/services/threadsUserDataService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const secret = await getThreadsAppSecretForPrivacyCallback();
  if (secret.ok === false) {
    console.error('[threads-deauthorize] app secret unavailable', { reason: secret.reason });
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }
  const signed = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>).signed_request : undefined;
  const payload = parseThreadsSignedRequest(signed, secret.secret);
  if (!payload) return res.status(401).json({ error: 'Invalid signed_request' });
  try {
    const result = await deauthorizeThreadsUser(payload.user_id);
    console.info('[threads-deauthorize] processed', { user_ref: threadsUserRef(payload.user_id), ...result });
    return res.status(200).json({ success: true });
  } catch {
    console.error('[threads-deauthorize] failed', { user_ref: threadsUserRef(payload.user_id) });
    return res.status(500).json({ error: 'Processing failed' });
  }
}

export default __createApiRoute(handler, { route: '/api/threads/deauthorize' });
