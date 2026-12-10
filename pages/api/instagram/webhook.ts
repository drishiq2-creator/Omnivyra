import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * GET  /api/instagram/webhook — Meta subscription handshake (hub.challenge)
 * POST /api/instagram/webhook — Instagram webhook deliveries (`object: "instagram"`)
 *
 * Public callback URL to register with Meta: https://www.omnivyra.com/api/instagram/webhook
 * (the www host: the apex 301-redirects, and Meta does not follow redirects).
 *
 * Configuration:
 *   INSTAGRAM_WEBHOOK_VERIFY_TOKEN (Vercel env) — the value typed into Meta's "Verify token" field.
 *   Signing secret — Instagram connects through the Facebook app, so Meta signs with THAT
 *     app's secret. It is resolved through the one OAuth credential resolver
 *     (getOAuthCredentialsForPlatform('instagram') → the Super Admin facebook row, else the
 *     FACEBOOK_* env fallback). Exactly one key; none configured → every POST is 401; a
 *     failed lookup → 503 (Meta redelivers).
 *
 * POST flow (acks fast; the work runs on the worker):
 *   0. A missing or malformed X-Hub-Signature-256 header → 401 before the body is read.
 *   1. Read the raw body (max 1 MiB → 413) and verify X-Hub-Signature-256 over those bytes.
 *   2. Keep only `comments` changes; map each to the Omnivyra post that owns the media
 *      (instagramWebhookIntake). Unowned media / other fields → acknowledged, dropped.
 *   3. Enqueue one targeted ingest job per owned post on `engagement-polling`, COALESCED per
 *      post per window (one job id per post per WEBHOOK_COALESCE_WINDOW_MS, delayed to the
 *      window's end): a burst of deliveries for one viral post is one pending job, which
 *      ingests every comment of the window. Then 200.
 *   A failed ownership read or enqueue answers 503 so Meta redelivers: nothing has been
 *   ingested at that point, and ingestion is idempotent per platform comment id.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  verifyHubHandshake,
  verifyHubSignature256,
  isWellFormedHubSignature,
  readRawBodyLimited,
  WebhookBodyTooLargeError,
} from '../../../backend/services/metaWebhookVerification';
import {
  extractInstagramCommentEvents,
  resolveOwnedInstagramPosts,
  instagramWebhookJobId,
  instagramWebhookJobDelayMs,
  ENGAGEMENT_WEBHOOK_INGEST_JOB,
  type EngagementWebhookIngestJobData,
} from '../../../backend/services/instagramWebhookIntake';
import { getOAuthCredentialsForPlatform } from '../../../backend/auth/oauthCredentialResolver';
import { getEngagementPollingQueue } from '../../../backend/queue/bullmqClient';
import { enqueueWithOutcome, isEnqueuePending } from '../../../backend/middleware/queueBackpressure';

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

export const config = {
  api: { bodyParser: false },
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    const decision = verifyHubHandshake(req.query as Record<string, unknown>, process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN);
    if (decision.ok) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(decision.challenge);
    }
    return res.status(403).json({ error: 'Verification failed' });
  }

  if (req.method === 'POST') {
    const signature = req.headers['x-hub-signature-256'];
    // NB-3: nothing unsigned is read. A missing/malformed header is refused first.
    if (!isWellFormedHubSignature(signature)) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRawBodyLimited(req, MAX_WEBHOOK_BODY_BYTES);
    } catch (err) {
      if (err instanceof WebhookBodyTooLargeError) return res.status(413).json({ error: 'Payload too large' });
      return res.status(400).json({ error: 'Unreadable body' });
    }

    // OQ-1: exactly ONE signing key, the Facebook app's secret via the credential resolver.
    let signingSecret: string | undefined;
    try {
      signingSecret = (await getOAuthCredentialsForPlatform('instagram'))?.client_secret || undefined;
    } catch {
      // A failed lookup is not "no secret": ask Meta to redeliver.
      console.error('[instagram-webhook] signing secret lookup failed');
      return res.status(503).json({ error: 'Temporarily unavailable' });
    }
    if (!verifyHubSignature256(rawBody, signature, [signingSecret])) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Invalid JSON' });
    }

    const summary = extractInstagramCommentEvents(payload);

    let triggers;
    try {
      triggers = await resolveOwnedInstagramPosts(summary.events);
    } catch {
      // A failed read is not "unowned": ask Meta to redeliver.
      console.error('[instagram-webhook] ownership lookup failed', { events: summary.events.length });
      return res.status(503).json({ error: 'Temporarily unavailable' });
    }

    let enqueued = 0;
    if (triggers.length > 0) {
      for (const trigger of triggers) {
        const data: EngagementWebhookIngestJobData = {
          source: 'instagram-webhook',
          scheduledPostIds: [trigger.scheduledPostId],
        };
        try {
          // G pass (b) item 3: the queue is obtained inside the try (a failure is 503 + redelivery, not 500).
          const queue = getEngagementPollingQueue();
          const now = Date.now();
          // G pass (b) item 2: a job DEDUPLICATED into an identical parked job will run, so the delivery is
          // accepted (was "not accepted" -> 503 under overflow). Anything that will not run -> 503.
          const outcome = await enqueueWithOutcome(queue, 'engagement-polling', ENGAGEMENT_WEBHOOK_INGEST_JOB, data, {
            jobId: instagramWebhookJobId(trigger.scheduledPostId, now),
            delay: instagramWebhookJobDelayMs(now),
            onDeferred: 'retract',
          });
          if (!isEnqueuePending(outcome)) throw new Error(`enqueue not accepted: ${outcome.status}`);
          enqueued += 1;
        } catch {
          console.error('[instagram-webhook] enqueue failed', { owned: triggers.length, enqueued });
          return res.status(503).json({ error: 'Temporarily unavailable' });
        }
      }
    }

    console.info('[instagram-webhook] delivery accepted', {
      comment_events: summary.events.length,
      owned_posts: triggers.length,
      enqueued,
      ignored: summary.ignored,
      truncated: summary.truncated,
    });
    return res.status(200).json({ received: true });
  }

  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}

export default __createApiRoute(handler, { route: '/api/instagram/webhook' });
