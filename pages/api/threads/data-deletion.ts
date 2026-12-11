import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * POST /api/threads/data-deletion — Threads use case "Data Deletion Requests URL" (TH-01).
 *
 * Meta calls this when a person asks for their data to be deleted. Body (form-encoded):
 * signed_request, verified exactly as /api/threads/deauthorize (THREADS app secret, read
 * even when the integration is disabled; constant time; issued_at window; fail closed:
 * secret unavailable -> 503, bad signature -> 401, nothing touched).
 * The deletion (threadsUserDataService.deleteThreadsUserData) runs and is VERIFIED before
 * answering; it is idempotent. Meta requires { url, confirmation_code }. A failure answers
 * 500 and issues no code (Meta retries).
 * Register in Meta: Use cases -> Threads -> Settings -> Data Deletion Requests URL:
 *   https://www.omnivyra.com/api/threads/data-deletion
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  getThreadsAppSecretForPrivacyCallback,
  parseThreadsSignedRequest,
  deleteThreadsUserData,
  issueThreadsDeletionCode,
  threadsUserRef,
} from '../../../backend/services/threadsUserDataService';
import { getCanonicalAppUrl } from '../../../backend/config/getCanonicalAppUrl';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const secret = await getThreadsAppSecretForPrivacyCallback();
  if (secret.ok === false) {
    console.error('[threads-data-deletion] app secret unavailable', { reason: secret.reason });
    return res.status(503).json({ error: 'Temporarily unavailable' });
  }
  const signed = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>).signed_request : undefined;
  const payload = parseThreadsSignedRequest(signed, secret.secret);
  if (!payload) return res.status(401).json({ error: 'Invalid signed_request' });
  try {
    const result = await deleteThreadsUserData(payload.user_id);
    const code = issueThreadsDeletionCode(secret.secret);
    console.info('[threads-data-deletion] completed', { user_ref: threadsUserRef(payload.user_id), ...result });
    return res.status(200).json({
      url: `${getCanonicalAppUrl()}/api/threads/data-deletion-status?code=${encodeURIComponent(code)}`,
      confirmation_code: code,
    });
  } catch {
    console.error('[threads-data-deletion] failed', { user_ref: threadsUserRef(payload.user_id) });
    return res.status(500).json({ error: 'Processing failed' });
  }
}

export default __createApiRoute(handler, { route: '/api/threads/data-deletion' });
