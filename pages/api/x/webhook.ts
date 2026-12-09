import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * GET  /api/x/webhook?crc_token=… — X Challenge-Response Check
 * POST /api/x/webhook             — X Activity API / Account Activity deliveries
 *
 * Production URL to register in the X Developer Console (Webhooks):
 *   https://www.omnivyra.com/api/x/webhook   (www: the apex 301-redirects; HTTPS, no port)
 *
 * Both are keyed with the app's OAuth 2.0 client secret, resolved through the one OAuth
 * credential resolver (Super Admin x row, else the X_* env fallback). Fail closed:
 * no secret → 401 (CRC fails, X keeps the webhook unvalidated); lookup failure → 503.
 * POST: the signature header shape is checked BEFORE the body is read (401); body max 1 MiB
 * (413); signature verified over the raw bytes (401). DM / mention events for connected,
 * company-bound X accounts enqueue a targeted ingest job per account per 60 s window
 * (engagement-polling, 'x-webhook-ingest'); everything else is acknowledged. A failed
 * account lookup or enqueue answers 503 so X redelivers (nothing was read yet).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { getOAuthCredentialsForPlatform } from '../../../backend/auth/oauthCredentialResolver';
import { readRawBodyLimited, WebhookBodyTooLargeError } from '../../../backend/services/metaWebhookVerification';
import {
  X_CRC_TOKEN_RE,
  xCrcResponseToken,
  isWellFormedXSignature,
  verifyXWebhookSignature,
  extractXWebhookTriggers,
  resolveXTriggeredAccounts,
  xWebhookJobId,
  xWebhookJobDelayMs,
  X_WEBHOOK_INGEST_JOB,
  type XWebhookIngestJobData,
} from '../../../backend/services/xWebhook';
import { getEngagementPollingQueue } from '../../../backend/queue/bullmqClient';
import { enqueueWithOutcome, isEnqueuePending } from '../../../backend/middleware/queueBackpressure';

export const config = { api: { bodyParser: false } };
const MAX_BODY_BYTES = 1024 * 1024;

async function clientSecret(): Promise<{ ok: true; secret: string | undefined } | { ok: false }> {
  try {
    return { ok: true, secret: (await getOAuthCredentialsForPlatform('x'))?.client_secret || undefined };
  } catch {
    return { ok: false };
  }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    const crc = req.query.crc_token;
    if (typeof crc !== 'string' || !X_CRC_TOKEN_RE.test(crc)) return res.status(400).json({ error: 'crc_token required' });
    const s = await clientSecret();
    if (!s.ok) { console.error('[x-webhook] client secret lookup failed'); return res.status(503).json({ error: 'Temporarily unavailable' }); }
    if (!s.secret) return res.status(401).json({ error: 'Not configured' });
    return res.status(200).json({ response_token: xCrcResponseToken(crc, s.secret) });
  }

  if (req.method === 'POST') {
    const signature = req.headers['x-twitter-webhooks-signature-oauth2'];
    if (!isWellFormedXSignature(signature)) return res.status(401).json({ error: 'Invalid signature' });
    let rawBody: Buffer;
    try {
      rawBody = await readRawBodyLimited(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof WebhookBodyTooLargeError) return res.status(413).json({ error: 'Payload too large' });
      return res.status(400).json({ error: 'Unreadable body' });
    }
    const s = await clientSecret();
    if (!s.ok) { console.error('[x-webhook] client secret lookup failed'); return res.status(503).json({ error: 'Temporarily unavailable' }); }
    if (!verifyXWebhookSignature(rawBody, signature, s.secret)) return res.status(401).json({ error: 'Invalid signature' });

    let payload: unknown;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }

    const { triggers, ignored } = extractXWebhookTriggers(payload);
    let accounts;
    try {
      accounts = await resolveXTriggeredAccounts(triggers);
    } catch {
      console.error('[x-webhook] account lookup failed', { triggers: triggers.length });
      return res.status(503).json({ error: 'Temporarily unavailable' });
    }
    let enqueued = 0;
    if (accounts.length) {
      const now = Date.now();
      for (const a of accounts) {
        const data: XWebhookIngestJobData = { source: 'x-webhook', socialAccountId: a.socialAccountId, kinds: a.kinds };
        try {
          // Same as the Instagram webhook (G pass b items 2-3): queue inside the try; deduplicated = accepted.
          const queue = getEngagementPollingQueue();
          const outcome = await enqueueWithOutcome(queue, 'engagement-polling', X_WEBHOOK_INGEST_JOB, data, {
            jobId: xWebhookJobId(a, now),
            delay: xWebhookJobDelayMs(now),
            onDeferred: 'retract',
          });
          if (!isEnqueuePending(outcome)) throw new Error(`not accepted: ${outcome.status}`);
          enqueued += 1;
        } catch {
          console.error('[x-webhook] enqueue failed', { accounts: accounts.length, enqueued });
          return res.status(503).json({ error: 'Temporarily unavailable' });
        }
      }
    }
    console.info('[x-webhook] delivery accepted', { triggers: triggers.length, accounts: accounts.length, enqueued, ignored });
    return res.status(200).json({ received: true });
  }

  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}

export default __createApiRoute(handler, { route: '/api/x/webhook' });
