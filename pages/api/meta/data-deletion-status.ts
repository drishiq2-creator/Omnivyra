import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * GET /api/meta/data-deletion-status?code=... — the status URL returned to Meta by
 * /api/meta/data-deletion (G-05). The deletion runs before a code is issued, so a code
 * that verifies (HMAC under the Facebook app secret; nothing stored) is COMPLETED.
 * Anything else is reported as not recognised. Shows no personal data.
 *
 * G pass (a) BL-2: when the app secret cannot be read (config unreadable) the page answers 503 "temporarily
 * unavailable", never "not recognised" (a read failure is not an unknown code).
 * NB-f: the code is an HMAC under the CURRENT Facebook app secret. Rotating the app secret (Super Admin or env)
 * invalidates every status link issued before the rotation: those links then show "not recognised" although the
 * deletion was done. Rotate only with that accepted (the deletion itself is not affected).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { getMetaAppSecretForPrivacyCallback } from '../../../backend/auth/oauthCredentialResolver';
import { verifyDeletionConfirmationCode } from '../../../backend/services/metaUserDataService';

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5">`
    + `<h1 style="font-size:1.4rem">${title}</h1><p>${body}</p><p><a href="/data-deletion">How Omnivyra handles data deletion</a></p></body></html>`;
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ error: 'Method not allowed' });
  }
  let secret: string | undefined;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    secret = (await getMetaAppSecretForPrivacyCallback()) || undefined;
  } catch {
    console.error('[meta-data-deletion-status] app secret lookup failed');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).send(page('Temporarily unavailable',
      'The status of this request cannot be checked right now. Please try again in a few minutes.'));
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  res.setHeader('Cache-Control', 'no-store');
  if (verifyDeletionConfirmationCode(code, secret)) {
    return res.status(200).send(page('Data deletion completed',
      'Your Facebook data deletion request has been processed. Omnivyra has deleted every access token it held from your Facebook login, removed your Facebook user id and the names, usernames, profile pictures and Page links of the Facebook, Instagram and Threads accounts connected through it, and disconnected those accounts. Posts a business published through those accounts remain in that business\'s own records.'));
  }
  return res.status(404).send(page('Request not recognised',
    'This confirmation code was not recognised. If you made a request through Facebook, please contact support with the code you received.'));
}

export default __createApiRoute(handler, { route: '/api/meta/data-deletion-status' });
