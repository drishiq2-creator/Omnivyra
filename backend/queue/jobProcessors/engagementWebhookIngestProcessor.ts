/**
 * Targeted engagement ingestion, triggered by a provider webhook (today:
 * Instagram `comments`, see pages/api/instagram/webhook).
 *
 * The `engagement-polling` queue carries two job kinds:
 *   - the hourly batch poll (job name 'poll', no data) → processEngagementPollingJob;
 *   - 'webhook-ingest' with `{ scheduledPostIds }` → processWebhookIngestJob here.
 * `processEngagementPollingQueueJob` is the single dispatcher every consumer of
 * the queue calls. A worker deployed before this module ran the batch poll for
 * every job, so a webhook job reaching an old worker degrades to a normal poll.
 *
 * Each post goes through the SAME path the batch poll uses: its owning company
 * comes from its own social account (`social_accounts.company_id`), each company
 * runs inside `runJob` (the tenant guard refuses a deleted / suspended company),
 * the per-tenant concurrency key is SHARED with the batch poll (the two never
 * race on one company's provider calls), and `ingestComments` does the provider
 * read, its own TPIG gate, persistence and the unified sync, idempotently per
 * platform comment id.
 */
import { supabase } from '../../db/supabaseClient';
import { ingestComments, createRefreshBudget } from '../../services/engagementIngestionService';
import { runJob } from '../../services/jobRunner';
import { processEngagementPollingJob } from './engagementPollingProcessor';
import { ENGAGEMENT_WEBHOOK_INGEST_JOB } from '../../services/instagramWebhookIntake';

/** One webhook job names few posts; anything larger is not a job we produced. */
export const MAX_WEBHOOK_INGEST_POSTS = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookIngestResult = {
  requested: number;
  processed: number;
  ingested_comments: number;
  failures: number;
  skipped_no_company: number;
  skipped_not_eligible: number;
};

type QueueJobLike = { id?: string | null; name?: string; data?: unknown; attemptsMade?: number };

/** Valid post ids from a webhook job's data, or null when the data is not ours. */
export function readWebhookIngestPostIds(data: unknown): string[] | null {
  const ids = (data as { scheduledPostIds?: unknown } | null)?.scheduledPostIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_WEBHOOK_INGEST_POSTS) return null;
  if (!ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) return null;
  return [...new Set(ids as string[])];
}

/** Valid data of an x-webhook-ingest job, or null. */
export function readXWebhookJob(data: unknown): { socialAccountId: string; kinds: Array<'dm' | 'mention'> } | null {
  const d = data as { socialAccountId?: unknown; kinds?: unknown } | null;
  if (!d || typeof d.socialAccountId !== 'string' || !UUID_RE.test(d.socialAccountId)) return null;
  const kinds = Array.isArray(d.kinds) ? d.kinds.filter((k): k is 'dm' | 'mention' => k === 'dm' || k === 'mention') : [];
  if (kinds.length === 0) return null;
  return { socialAccountId: d.socialAccountId, kinds: [...new Set(kinds)] };
}

/** The one dispatcher for `engagement-polling` jobs. */
export async function processEngagementPollingQueueJob(job: QueueJobLike | undefined): Promise<unknown> {
  if (job?.name === 'x-webhook-ingest') {
    const x = readXWebhookJob(job.data);
    if (!x) {
      console.warn('[engagementWebhookIngest] malformed x-webhook-ingest job ignored', { jobId: job.id ?? null });
      return null;
    }
    const { ingestXForTriggeredAccount } = await import('../../services/engagement/xEngagementIngestion');
    // G (c) N-2: the run is keyed on THIS job + attempt (BullMQ attemptsMade counts finished attempts).
    const result = await ingestXForTriggeredAccount(x.socialAccountId, x.kinds, undefined, {
      jobId: job.id ?? null,
      attempt: (typeof job.attemptsMade === 'number' ? job.attemptsMade : 0) + 1,
    });
    console.log('[engagementWebhookIngest] x', { jobId: job.id ?? null, ...result });
    return result;
  }
  if (job?.name === ENGAGEMENT_WEBHOOK_INGEST_JOB) {
    const ids = readWebhookIngestPostIds(job.data);
    if (!ids) {
      // Not a shape we enqueue. Never widen a malformed trigger into a full poll.
      console.warn('[engagementWebhookIngest] malformed webhook-ingest job ignored', { jobId: job.id ?? null });
      return null;
    }
    return processWebhookIngestJob(ids, job.id ?? null);
  }
  const result = await processEngagementPollingJob();
  // X closure (2026-12-08): mentions / DMs for connected X accounts. Each part is behind
  // its own switch (default off: every X read is billed) and NEVER fails the batch poll.
  try {
    const { ingestXEngagement } = await import('../../services/engagement/xEngagementIngestion');
    await ingestXEngagement();
  } catch (err) {
    console.warn('[engagementPolling] X engagement ingestion failed (non-fatal)', err instanceof Error ? err.name : 'unknown');
  }
  return result;
}

type PostRow = {
  id: string;
  social_accounts: Array<{ company_id: string | null }> | { company_id: string | null } | null;
};

export async function processWebhookIngestJob(
  scheduledPostIds: string[],
  jobId: string | null,
): Promise<WebhookIngestResult> {
  const { data, error } = await supabase
    .from('scheduled_posts')
    .select('id, social_accounts(company_id)')
    .in('id', scheduledPostIds)
    .eq('status', 'published')
    .not('platform_post_id', 'is', null);
  if (error) {
    // Throw: BullMQ retries (the queue's attempts/backoff). A read failure is not "no posts".
    throw new Error('[engagementWebhookIngest] scheduled_posts lookup failed');
  }
  const rows = (data ?? []) as unknown as PostRow[];

  const result: WebhookIngestResult = {
    requested: scheduledPostIds.length,
    processed: 0,
    ingested_comments: 0,
    failures: 0,
    skipped_no_company: 0,
    skipped_not_eligible: scheduledPostIds.length - rows.length,
  };

  let pressure = false;
  for (const row of rows) {
    const joined = Array.isArray(row.social_accounts)
      ? row.social_accounts
      : row.social_accounts ? [row.social_accounts] : [];
    const orgId = joined[0]?.company_id ?? null;
    if (!orgId) {
      result.skipped_no_company += 1;
      continue;
    }
    const outcome = await runJob(
      {
        jobName:        'queue:engagement-webhook-ingest',
        triggerSource:  'queue',
        tenantId:       orgId,
        principalKind:  'queue:engagement-polling',
        idempotencyKey: `queue:engagement-webhook-ingest:${orgId}:${row.id}:${jobId ?? 'nojob'}`,
        retryOwner:     'external',
        // SHARED with the batch poll: one engagement ingestion per company at a time.
        concurrency: {
          key:                 `tenant:${orgId}:queue:engagement-polling`,
          max:                 1,
          maxPerSecond:        10,
          maxRetriesPerMinute: 12,
        },
      },
      async () => ingestComments(row.id, { refreshBudget: createRefreshBudget() }),
    );
    result.processed += 1;
    if (outcome.status === 'completed') {
      if (outcome.result.success) result.ingested_comments += outcome.result.ingested;
      else result.failures += 1;
    } else if (outcome.status === 'pressure_rejected') {
      pressure = true;
      result.failures += 1;
    } else {
      result.failures += 1;
    }
  }

  console.log('[engagementWebhookIngest] done', { jobId, ...result });
  if (pressure) {
    // The company's batch poll (or another trigger) holds the slot: let BullMQ retry
    // later. Re-running is safe: ingestion is idempotent per platform comment id.
    throw new Error('[engagementWebhookIngest] tenant ingestion busy; retry');
  }
  return result;
}
