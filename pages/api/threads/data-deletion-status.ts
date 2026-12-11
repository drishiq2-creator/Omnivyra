import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * GET /api/threads/data-deletion-status?code=... — the status URL returned to Meta (TH-01).
 * Shows only whether a confirmation code verifies (HMAC under the Threads app secret).
 * Codes are issued only after a verified deletion, so a valid code means "completed".
 * No lookup, no personal data, no writes.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  getThreadsAppSecretForPrivacyCallback,
  verifyThreadsDeletionCode,
} from '../../../backend/services/threadsUserDataService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const secret = await getThreadsAppSecretForPrivacyCallback();
  if (secret.ok === false) return res.status(503).json({ error: 'Temporarily unavailable' });
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  if (!verifyThreadsDeletionCode(code, secret.secret)) {
    return res.status(404).json({ status: 'unknown', message: 'No deletion request matches this code.' });
  }
  return res.status(200).json({
    status: 'completed',
    message: 'Your Threads data held by Omnivyra was deleted: connection tokens removed and the account record scrubbed.',
  });
}

export default __createApiRoute(handler, { route: '/api/threads/data-deletion-status' });
