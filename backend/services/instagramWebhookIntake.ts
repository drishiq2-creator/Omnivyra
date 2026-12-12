/**
 * Instagram webhook intake: turn a verified Meta `object: "instagram"` delivery
 * into targeted comment-ingestion jobs, for media Omnivyra itself published.
 *
 * The webhook is a TRIGGER, not a data source. It never writes comment content.
 * For each `comments` change it finds the Omnivyra scheduled post that owns the
 * media, and the worker then runs the existing `ingestComments(scheduled_post_id)`:
 * the same provider read (with that post's own account token), tenant
 * resolution, persistence and unified-engagement sync the hourly poll uses.
 *
 * Tenant binding comes only from Omnivyra's own rows, never from payload ids
 * alone. A post is chosen only when BOTH hold:
 *   - an Instagram `social_accounts` row has `platform_user_id` = the entry id
 *     (the professional account that received the comment), and
 *   - a PUBLISHED `scheduled_posts` row of THAT account has
 *     `platform_post_id` = the comment's media id.
 * Anything else (native media, unknown accounts, other fields such as mentions
 * or messages) is acknowledged and dropped: no job.
 *
 * No PII is logged here: no comment text, usernames or commenter ids.
 */
import { createHash } from 'crypto';
import { supabase } from '../db/supabaseClient';

/** Instagram ids are numeric strings. Anything else is not an id we look up. */
const IG_ID_RE = /^[0-9]{1,32}$/;

/** Upper bound on comment events read from one delivery (Meta batches). */
export const MAX_EVENTS_PER_DELIVERY = 500;

export type InstagramCommentEvent = {
  /** The Instagram professional account that received the comment (entry.id). */
  accountId: string;
  /** The commented media (change.value.media.id). */
  mediaId: string;
  /** The comment (change.value.id); used only for job de-duplication. */
  commentId: string;
};

export type InstagramDeliverySummary = {
  events: InstagramCommentEvent[];
  /** Count of changes ignored, by field name ('_malformed' for unreadable ones). Field names only. */
  ignored: Record<string, number>;
  truncated: boolean;
};

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** Field names are logged; keep them short and plain. */
function safeFieldName(field: unknown): string {
  return typeof field === 'string' && /^[a-z_]{1,40}$/.test(field) ? field : '_malformed';
}

/**
 * Read the `comments` changes out of a parsed delivery. Pure; never throws.
 * A delivery whose `object` is not "instagram" yields no events.
 */
export function extractInstagramCommentEvents(payload: unknown): InstagramDeliverySummary {
  const events: InstagramCommentEvent[] = [];
  const ignored: Record<string, number> = {};
  let truncated = false;
  const p = payload as { object?: unknown; entry?: unknown } | null;
  if (!p || typeof p !== 'object' || p.object !== 'instagram' || !Array.isArray(p.entry)) {
    bump(ignored, '_not_instagram');
    return { events, ignored, truncated };
  }
  for (const entry of p.entry as Array<Record<string, unknown> | null>) {
    const accountId = entry && typeof entry.id === 'string' ? entry.id : null;
    // Messaging events arrive under entry.messaging[], not changes[]: unsupported, counted.
    if (entry && Array.isArray(entry.messaging)) {
      for (let i = 0; i < entry.messaging.length; i++) bump(ignored, 'messaging');
    }
    const changes = entry && Array.isArray(entry.changes) ? (entry.changes as Array<Record<string, unknown> | null>) : [];
    for (const change of changes) {
      const field = safeFieldName(change?.field);
      if (field !== 'comments') { bump(ignored, field); continue; }
      const value = (change?.value ?? null) as { id?: unknown; media?: { id?: unknown } | null } | null;
      const mediaId = value?.media && typeof value.media.id === 'string' ? value.media.id : null;
      const commentId = typeof value?.id === 'string' ? value.id : null;
      if (!accountId || !IG_ID_RE.test(accountId) || !mediaId || !IG_ID_RE.test(mediaId) || !commentId || !IG_ID_RE.test(commentId)) {
        bump(ignored, '_malformed');
        continue;
      }
      if (events.length >= MAX_EVENTS_PER_DELIVERY) { truncated = true; continue; }
      events.push({ accountId, mediaId, commentId });
    }
  }
  return { events, ignored, truncated };
}

export type OwnedPostTrigger = {
  scheduledPostId: string;
  /** Sorted, de-duplicated comment ids that triggered this post (for the job id). */
  commentIds: string[];
};

/** A database read failed: this is NOT "unowned", and the caller must not ack it as such. */
export class InstagramOwnershipLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstagramOwnershipLookupError';
  }
}

/**
 * Map comment events to the Omnivyra scheduled posts that own the media (see the
 * module comment for the binding rule). Throws `InstagramOwnershipLookupError`
 * when a read fails; returns [] when nothing is owned.
 */
export async function resolveOwnedInstagramPosts(
  events: ReadonlyArray<InstagramCommentEvent>,
): Promise<OwnedPostTrigger[]> {
  if (events.length === 0) return [];
  const accountIds = [...new Set(events.map((e) => e.accountId))];

  const { data: accounts, error: accountError } = await supabase
    .from('social_accounts')
    .select('id, platform_user_id')
    .ilike('platform', 'instagram')
    .in('platform_user_id', accountIds);
  if (accountError) throw new InstagramOwnershipLookupError('social_accounts lookup failed');

  // social_accounts.id -> the IG professional account id it is bound to.
  const igIdBySocialAccount = new Map<string, string>();
  for (const row of (Array.isArray(accounts) ? accounts : []) as Array<{ id?: unknown; platform_user_id?: unknown }>) {
    if (typeof row?.id === 'string' && typeof row.platform_user_id === 'string') {
      igIdBySocialAccount.set(row.id, row.platform_user_id);
    }
  }
  if (igIdBySocialAccount.size === 0) return [];

  const mediaIds = [...new Set(events.map((e) => e.mediaId))];
  const { data: posts, error: postError } = await supabase
    .from('scheduled_posts')
    .select('id, platform_post_id, social_account_id')
    .in('social_account_id', [...igIdBySocialAccount.keys()])
    .in('platform_post_id', mediaIds)
    .eq('status', 'published');
  if (postError) throw new InstagramOwnershipLookupError('scheduled_posts lookup failed');

  const triggers = new Map<string, Set<string>>();
  for (const post of (Array.isArray(posts) ? posts : []) as Array<{ id?: unknown; platform_post_id?: unknown; social_account_id?: unknown }>) {
    if (typeof post?.id !== 'string' || typeof post.platform_post_id !== 'string' || typeof post.social_account_id !== 'string') continue;
    const igAccountId = igIdBySocialAccount.get(post.social_account_id);
    if (!igAccountId) continue;
    // Both bindings must hold for the SAME event: this account received a comment on this media.
    for (const e of events) {
      if (e.accountId === igAccountId && e.mediaId === post.platform_post_id) {
        const set = triggers.get(post.id) ?? new Set<string>();
        set.add(e.commentId);
        triggers.set(post.id, set);
      }
    }
  }
  return [...triggers.entries()].map(([scheduledPostId, ids]) => ({
    scheduledPostId,
    commentIds: [...ids].sort(),
  }));
}

/**
 * NB-1 (G, 2026-12-08): coalesce per POST per window. One job id per
 * (scheduled post, window), and the job is DELAYED to the window's end, so every
 * delivery for that post inside the window maps to the same pending job (BullMQ
 * ignores a duplicate id while it is delayed/waiting), and the one run that follows
 * ingests every comment of the window. A viral post is at most one pending job per
 * window instead of one job per comment, which flooded the queue the batch poll
 * shares. (BullMQ custom ids must not contain ':'.)
 */
export const WEBHOOK_COALESCE_WINDOW_MS = 60_000;
/** Slack after the window closes, so late deliveries of that window are covered. */
export const WEBHOOK_COALESCE_SLACK_MS = 2_000;

export function instagramWebhookWindow(now: number): number {
  return Math.floor(now / WEBHOOK_COALESCE_WINDOW_MS);
}

export function instagramWebhookJobId(scheduledPostId: string, now: number): string {
  const digest = createHash('sha256')
    .update(`${scheduledPostId}|${instagramWebhookWindow(now)}`)
    .digest('hex');
  return `igwh-${digest.slice(0, 40)}`;
}

/** Delay until the end of the current window (+ slack). */
export function instagramWebhookJobDelayMs(now: number): number {
  const windowEnd = (instagramWebhookWindow(now) + 1) * WEBHOOK_COALESCE_WINDOW_MS;
  return windowEnd - now + WEBHOOK_COALESCE_SLACK_MS;
}

/** Job name and payload shared by the route (producer) and the worker (consumer). */
export const ENGAGEMENT_WEBHOOK_INGEST_JOB = 'webhook-ingest';
export type EngagementWebhookIngestJobData = {
  source: 'instagram-webhook';
  scheduledPostIds: string[];
};
