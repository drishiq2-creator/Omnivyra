import { ownedDbTable, ownedDbRpc } from '../db/writeOwner';
import { safeEnqueue } from '../middleware/queueBackpressure';
/**
 * Engagement Normalization Service
 *
 * Synchronization layer for the Unified Engagement Data Model.
 * Resolves engagement_sources, engagement_authors, engagement_threads,
 * and inserts into engagement_messages.
 *
 * Used by engagementIngestionService when comments are persisted to post_comments.
 * Does not modify post_comments or break existing pipelines.
 */

import { supabase } from '../db/supabaseClient';
import { recordMetric } from './systemHealthMetricsService';
import { getConversationMemoryRebuildQueue } from '../queue/bullmqClient';

export type NormalizedAuthorInput = {
  platform: string;
  platform_user_id: string;
  username?: string | null;
  display_name?: string | null;
  profile_url?: string | null;
  avatar_url?: string | null;
};

export type NormalizedMessageInput = {
  thread_id: string;
  source_id: string | null;
  author_id: string | null;
  platform: string;
  platform_message_id: string;
  /**
   * NP-3 G F2: undefined = UNKNOWN and is not sent - the merge keeps a stored type (a re-sync that cannot tell a reply
   * from a comment must never downgrade a stored 'reply' / 'dm'); a NEW row is a 'comment'. Set it only when the
   * caller knows it.
   */
  message_type?: 'comment' | 'reply' | 'mention' | 'dm';
  parent_message_id?: string | null;
  content: string;
  raw_payload?: Record<string, unknown> | null;
  /**
   * NP-3: undefined / null = UNKNOWN. An unknown count is not sent, so it never overwrites a stored count (the merge
   * RPC keeps it; a new row stores the column default 0). Send 0 only when the platform said 0.
   */
  like_count?: number | null;
  reply_count?: number | null;
  sentiment_score?: number | null;
  platform_created_at?: string | null;
  post_comment_id?: string | null;
  platform_parent_id?: string | null;
  /** G2: 'company' for rows authored by the connected account (with direction 'outgoing'); never downgraded. */
  actor_type?: 'user' | 'company';
  /**
   * Direction decided from evidence the caller holds (e.g. X DM sender_id vs the connected account id). When set it
   * is written IN the upsert (no second write that could fail and leave a wrong direction). When unset the column is
   * not stated (a re-sync never overwrites an 'outgoing' set elsewhere) and a new row is normalised as below.
   */
  direction?: 'incoming' | 'outgoing';
};

const normalizePlatform = (p: string) => (p || '').toString().trim().toLowerCase();

/**
 * Resolve or create engagement_source by platform.
 */
export async function resolveSource(
  platform: string,
  sourceType: 'api' | 'rpa' = 'api'
): Promise<string | null> {
  const p = normalizePlatform(platform);
  if (!p) return null;

  const { data: existing, error: fetchError } = await ownedDbTable('engagement_sources')
    .select('id')
    .eq('platform', p)
    .maybeSingle();

  if (fetchError) {
    console.warn('[engagementNormalization] resolveSource fetch error', fetchError.message);
    return null;
  }
  if (existing?.id) return existing.id;

  const { data: inserted, error: insertError } = await ownedDbTable('engagement_sources')
    .insert({ platform: p, source_type: sourceType })
    .select('id')
    .single();

  if (insertError) {
    console.warn('[engagementNormalization] resolveSource insert error', insertError.message);
    return null;
  }
  return inserted?.id ?? null;
}

/**
 * Resolve or create engagement_author.
 * platform_user_id is required; use username or profile_url as fallback when platform does not provide ID.
 */
export async function resolveAuthor(input: NormalizedAuthorInput): Promise<string | null> {
  const platform = normalizePlatform(input.platform);
  const platformUserId = (input.platform_user_id || '').toString().trim();
  if (!platform || !platformUserId) return null;

  const { data: existing, error: fetchError } = await ownedDbTable('engagement_authors')
    .select('id')
    .eq('platform', platform)
    .eq('platform_user_id', platformUserId)
    .maybeSingle();

  if (fetchError) {
    console.warn('[engagementNormalization] resolveAuthor fetch error', fetchError.message);
    return null;
  }
  if (existing?.id) return existing.id;

  const now = new Date().toISOString();
  const { data: inserted, error: insertError } = await ownedDbTable('engagement_authors')
    .insert({
      platform,
      platform_user_id: platformUserId,
      username: input.username ?? null,
      display_name: input.display_name ?? null,
      profile_url: input.profile_url ?? null,
      avatar_url: input.avatar_url ?? null,
      created_at: now,
      updated_at: now,
    })
    .select('id')
    .single();

  if (insertError) {
    console.warn('[engagementNormalization] resolveAuthor insert error', insertError.message);
    return null;
  }
  return inserted?.id ?? null;
}

export type ResolveThreadInput = {
  platform: string;
  platform_thread_id: string;
  source_id: string | null;
  organization_id: string | null;
  root_message_id?: string | null;
  /** NP-3: the connected account the thread was read through. Set only on a thread that has none. */
  social_account_id?: string | null;
  /** NP-3: merged into the thread's raw_payload by mergeThreadPayload (origin rule N8). */
  raw_payload?: Record<string, unknown> | null;
};

type ThreadPayload = Record<string, unknown>;

/**
 * NP-3 (design §2, N8): merge a thread's raw_payload. Every key the caller gives wins, except:
 *   - origin is set ONCE, with one upgrade: 'native' -> 'omnivyra' (a scheduled post for this platform post was seen);
 *   - scheduled_post_id is added, never removed or replaced.
 * A NULL / non-object stored payload counts as {}.
 */
export function mergeThreadPayload(stored: unknown, given: ThreadPayload): ThreadPayload {
  const s: ThreadPayload = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as ThreadPayload) : {};
  const out: ThreadPayload = { ...s, ...given };
  if (s.origin !== undefined && s.origin !== null) {
    out.origin = s.origin === 'native' && given.origin === 'omnivyra' ? 'omnivyra' : s.origin;
  }
  if (s.scheduled_post_id !== undefined && s.scheduled_post_id !== null) out.scheduled_post_id = s.scheduled_post_id;
  return out;
}

const canonicalJson = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

const THREAD_PAYLOAD_CAS_ATTEMPTS = 3;

/**
 * NP-3: bring an EXISTING thread up to date. Writes only what would change:
 *   - social_account_id only when the thread has none (`.is('social_account_id', null)` on the write itself);
 *   - raw_payload by compare-and-swap on the payload that was read (a concurrent writer's keys are never lost: a
 *     swap that matches no row re-reads and merges again). Best-effort: a failure is logged, the thread id stands.
 */
async function updateExistingThread(
  existing: { id: string; social_account_id?: string | null; raw_payload?: unknown },
  socialAccountId: string | null,
  payload: ThreadPayload | null,
): Promise<void> {
  if (socialAccountId && !existing.social_account_id) {
    const { error } = await ownedDbTable('engagement_threads')
      .update({ social_account_id: socialAccountId })
      .eq('id', existing.id)
      .is('social_account_id', null);
    // dropped-error-exempt: a best-effort WRITE on a thread that exists; the thread id returned is still true, the fill is retried on the next sync.
    if (error) console.warn('[engagementNormalization] resolveThread social_account_id error', error.message);
  }
  if (!payload) return;
  let stored: unknown = existing.raw_payload ?? null;
  for (let attempt = 1; attempt <= THREAD_PAYLOAD_CAS_ATTEMPTS; attempt++) {
    const merged = mergeThreadPayload(stored, payload);
    if (stored !== null && canonicalJson(merged) === canonicalJson(stored)) return; // nothing would change
    let swap = ownedDbTable('engagement_threads').update({ raw_payload: merged }).eq('id', existing.id);
    swap = stored === null ? swap.is('raw_payload', null) : swap.eq('raw_payload', JSON.stringify(stored));
    const { data: swapped, error } = await swap.select('id');
    // dropped-error-exempt: the compare-and-swap is a best-effort WRITE (void); nothing reads this as an answer, and the merge is retried on the next sync.
    if (error) {
      console.warn('[engagementNormalization] resolveThread raw_payload error', error.message);
      return;
    }
    if (Array.isArray(swapped) && swapped.length > 0) return;
    const { data: reread, error: rereadError } = await ownedDbTable('engagement_threads')
      .select('raw_payload')
      .eq('id', existing.id)
      .maybeSingle();
    if (rereadError || !reread) {
      console.warn('[engagementNormalization] resolveThread raw_payload re-read failed', rereadError?.message ?? 'thread gone');
      return;
    }
    stored = reread.raw_payload ?? null;
  }
  // NP-3 G F5 (the fix is PL-245, a package-4 precondition: a server-side jsonb merge). Every swap matched no row:
  // concurrent writers, OR the stored jsonb never equals the compared JSON text (number / key drift), in which case
  // the origin upgrade never lands. A stable tag so it can be counted.
  console.warn('[engagementNormalization] THREAD_PAYLOAD_CAS_UNMATCHED', existing.id, `attempts=${THREAD_PAYLOAD_CAS_ATTEMPTS}`);
}

/**
 * Resolve or create engagement_thread.
 * platform_thread_id = platform_post_id (conversation under a post).
 * NP-3: a concurrent create (23505 on the thread's unique key) returns the thread the other writer created.
 */
export async function resolveThread(input: ResolveThreadInput): Promise<string | null> {
  const platform = normalizePlatform(input.platform);
  const platformThreadId = (input.platform_thread_id || '').toString().trim();
  if (!platform || !platformThreadId) return null;

  const orgId = input.organization_id?.trim() || null;
  const socialAccountId = input.social_account_id?.trim() || null;
  const payload = input.raw_payload && typeof input.raw_payload === 'object' ? input.raw_payload : null;

  const find = () => {
    let query = ownedDbTable('engagement_threads')
      .select('id, social_account_id, raw_payload')
      .eq('platform', platform)
      .eq('platform_thread_id', platformThreadId);
    query = orgId ? query.eq('organization_id', orgId) : query.is('organization_id', null);
    return query.maybeSingle();
  };

  const { data: existing, error: fetchError } = await find();

  if (fetchError) {
    console.warn('[engagementNormalization] resolveThread fetch error', fetchError.message);
    return null;
  }
  if (existing?.id) {
    await updateExistingThread(existing, socialAccountId, payload);
    return existing.id;
  }

  const now = new Date().toISOString();
  const { data: inserted, error: insertError } = await ownedDbTable('engagement_threads')
    .insert({
      platform,
      platform_thread_id: platformThreadId,
      source_id: input.source_id ?? null,
      organization_id: orgId,
      root_message_id: input.root_message_id ?? null,
      ...(socialAccountId ? { social_account_id: socialAccountId } : {}),
      ...(payload ? { raw_payload: mergeThreadPayload(null, payload) } : {}),
      created_at: now,
      updated_at: now,
    })
    .select('id')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      const { data: winner, error: winnerError } = await find();
      if (!winnerError && winner?.id) {
        await updateExistingThread(winner, socialAccountId, payload);
        return winner.id;
      }
      console.warn('[engagementNormalization] resolveThread race re-select failed', winnerError?.message ?? 'not found');
      return null;
    }
    console.warn('[engagementNormalization] resolveThread insert error', insertError.message);
    return null;
  }
  return inserted?.id ?? null;
}

export type SyncFromPostCommentsInput = {
  platform_post_id: string;
  organization_id: string | null;
  platform: string;
  scheduled_post_id: string;
};

export type PostCommentRowForSync = {
  platform_comment_id: string;
  platform: string;
  author_name: string;
  author_username?: string | null;
  author_profile_url?: string | null;
  author_avatar_url?: string | null;
  content: string;
  platform_created_at?: string | null;
  /** NP-3 G F1: null / undefined = unknown (not sent). */
  like_count?: number | null;
  reply_count?: number | null;
};

/**
 * Sync a batch of post_comments into the unified engagement model.
 * Call after persistComments. Resolves source, authors, thread; inserts messages.
 */
export async function syncFromPostComments(
  rows: PostCommentRowForSync[],
  context: SyncFromPostCommentsInput
): Promise<{ synced: number; errors: number }> {
  if (rows.length === 0) return { synced: 0, errors: 0 };

  const sourceId = await resolveSource(context.platform, 'api');
  const threadId = await resolveThread({
    platform: context.platform,
    platform_thread_id: context.platform_post_id,
    source_id: sourceId,
    organization_id: context.organization_id,
    // NP-3 (N8): a thread under a post Omnivyra scheduled; upgrades a thread the native poll created first.
    raw_payload: { origin: 'omnivyra', scheduled_post_id: context.scheduled_post_id },
  });
  if (!threadId) {
    console.warn('[engagementNormalization] syncFromPostComments: could not resolve thread');
    return { synced: 0, errors: rows.length };
  }

  const { data: postComments } = await ownedDbTable('post_comments')
    .select('id, platform_comment_id')
    .eq('scheduled_post_id', context.scheduled_post_id)
    .in('platform_comment_id', rows.map((r) => r.platform_comment_id));
  const commentIdByPlatformId = new Map<string, string>();
  (postComments ?? []).forEach((r: { id: string; platform_comment_id: string }) => {
    commentIdByPlatformId.set(r.platform_comment_id, r.id);
  });

  const sorted = [...rows].sort((a, b) => {
    const atA = a.platform_created_at ?? '';
    const atB = b.platform_created_at ?? '';
    return atA.localeCompare(atB);
  });

  let synced = 0;
  let errors = 0;
  for (const row of sorted) {
    const platformUserId =
      (row.author_username || row.author_profile_url || row.author_name || '').toString().trim() ||
      `anon_${row.platform_comment_id}`;
    const authorId = await resolveAuthor({
      platform: row.platform,
      platform_user_id: platformUserId,
      username: row.author_username ?? null,
      display_name: row.author_name ?? null,
      profile_url: row.author_profile_url ?? null,
      avatar_url: row.author_avatar_url ?? null,
    });
    // NP-3 (NB3): an absent count is UNKNOWN and is not sent (was `?? 0`, which erased a count another writer knew).
    const merged = await mergeMessage({
      thread_id: threadId,
      source_id: sourceId,
      author_id: authorId,
      platform: row.platform,
      platform_message_id: row.platform_comment_id,
      // NP-3 G F2: no message_type - the scheduled poll cannot tell a reply from a comment (a new row is a comment).
      parent_message_id: null,
      content: row.content,
      raw_payload: { ingest_path: 'scheduled_poll' },
      like_count: row.like_count,
      reply_count: row.reply_count,
      platform_created_at: row.platform_created_at ?? null,
      post_comment_id: commentIdByPlatformId.get(row.platform_comment_id) ?? null,
    });
    if (merged) {
      const msgId = merged.id;
      // ENG-004: the message may live under another thread of this tenant; downstream work uses ITS thread.
      const msgThreadId = merged.thread_id;
      synced++;
      void import('./engagementConversationIntelligenceService')
        .then(({ analyzeMessage }) => analyzeMessage(msgId, context.organization_id))
        .catch((err) => console.warn('[engagementNormalization] analyzeMessage async error', err?.message));

      if (context.organization_id) {
        void import('./leadDetectionService')
          .then(({ processMessageForLeads }) =>
            processMessageForLeads({
              organization_id: context.organization_id,
              message_id: msgId,
              thread_id: msgThreadId,
              author_id: authorId ?? null,
              content: row.content ?? '',
              intent: null,
              sentiment: null,
              thread_context: null,
              // A4: the campaign post these comments answer. Previously dropped
              // here; now carried onto the lead signal's metadata and from there
              // into the canonical lead's provenance evidence.
              campaign_context: { scheduled_post_id: context.scheduled_post_id ?? null },
            })
          )
          .catch((err) => console.warn('[engagementNormalization] processMessageForLeads async error', err?.message));
      }
    } else errors++;
  }

  if (synced > 0) {
    void recordMetric('engagement_ingestion', 'messages_ingested', synced, 'count').catch(() => {});
    void recordMetric('engagement_ingestion', 'threads_updated', 1, 'count').catch(() => {});
  }

  return { synced, errors };
}

export type CommunityMessageInput = {
  thread_id: string;
  message_id: string;
  author: string;
  text: string;
  created_at: string;
  platform: string;
};

/**
 * Sync community platform messages into engagement_messages.
 * Used when platform_category = community; adapter returns normalized CommunityMessage[].
 */
export async function syncFromCommunityMessages(
  rows: CommunityMessageInput[],
  context: { platform: string; organization_id: string | null; channel_id: string }
): Promise<{ synced: number; errors: number }> {
  if (rows.length === 0) return { synced: 0, errors: 0 };

  const sourceId = await resolveSource(context.platform, 'api');
  const threadId = await resolveThread({
    platform: context.platform,
    platform_thread_id: context.channel_id,
    source_id: sourceId,
    organization_id: context.organization_id,
  });
  if (!threadId) {
    console.warn('[engagementNormalization] syncFromCommunityMessages: could not resolve thread');
    return { synced: 0, errors: rows.length };
  }

  const sorted = [...rows].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  let synced = 0;
  let errors = 0;
  for (const row of sorted) {
    const platformUserId = (row.author || '').toString().trim() || `anon_${row.message_id}`;
    const authorId = await resolveAuthor({
      platform: row.platform,
      platform_user_id: platformUserId,
      username: row.author ?? null,
      display_name: row.author ?? null,
      profile_url: null,
      avatar_url: null,
    });
    // NP-3 (NB3): community messages carry no counts; none are sent (a literal 0 would erase a known count).
    const merged = await mergeMessage({
      thread_id: threadId,
      source_id: sourceId,
      author_id: authorId,
      platform: row.platform,
      platform_message_id: row.message_id,
      // NP-3 G F2: no message_type - the community feed does not say (a new row is a comment).
      parent_message_id: null,
      content: row.text ?? '',
      platform_created_at: row.created_at ?? null,
      post_comment_id: null,
    });
    if (merged) {
      const msgId = merged.id;
      const msgThreadId = merged.thread_id;
      synced++;
      if (context.organization_id) {
        void import('./communitySignalService')
          .then(({ analyzeAndStoreSignals }) =>
            analyzeAndStoreSignals({
              organization_id: context.organization_id,
              platform: context.platform,
              message_id: msgId,
              thread_id: msgThreadId,
              author_id: authorId ?? null,
              content: row.text ?? '',
            })
          )
          .catch((err) => console.warn('[engagementNormalization] analyzeAndStoreSignals', (err as Error)?.message));
        void import('./leadDetectionService')
          .then(({ processMessageForLeads }) =>
            processMessageForLeads({
              organization_id: context.organization_id,
              message_id: msgId,
              thread_id: msgThreadId,
              author_id: authorId ?? null,
              content: row.text ?? '',
              intent: null,
              sentiment: null,
              thread_context: null,
            })
          )
          .catch((err) => console.warn('[engagementNormalization] processMessageForLeads', (err as Error)?.message));
      }
    } else {
      errors++;
    }
  }
  if (synced > 0) {
    void recordMetric('engagement_ingestion', 'messages_ingested', synced, 'count').catch(() => {});
  }
  return { synced, errors };
}

export type MergedMessage = { id: string; thread_id: string };

/**
 * NP-3 (design v2.5 §2 G3): THE message writer. ONE call of public.merge_engagement_message (migration
 * 20270316000120), atomic per row: links are never nulled, a blank content never erases, an unknown count never
 * overwrites, raw_payload is merged by key, an 'outgoing' / 'company' row is never downgraded, and a new social row
 * gets the canonical 'incoming' (E-10; WhatsApp keeps 'inbound') - all inside the same statement, no second write.
 * ENG-004: when the same platform message already lives under ANOTHER thread of the tenant, that row is merged and
 * ITS thread is returned - callers use the returned thread_id downstream.
 * An error or an empty answer is a failure (null); the RPC is idempotent, so the next run simply merges again.
 */
export async function mergeMessage(input: NormalizedMessageInput): Promise<MergedMessage | null> {
  const { thread_id, platform_message_id, platform } = input;
  if (!thread_id || !platform_message_id || !platform) return null;

  const p: Record<string, unknown> = {
    thread_id,
    platform: normalizePlatform(platform),
    platform_message_id,
    content: input.content ?? '',
  };
  const known = (key: string, value: unknown) => { if (value !== undefined && value !== null) p[key] = value; };
  known('source_id', input.source_id);
  known('author_id', input.author_id);
  known('parent_message_id', input.parent_message_id);
  known('platform_parent_id', input.platform_parent_id);
  known('raw_payload', input.raw_payload);
  known('like_count', input.like_count);
  known('reply_count', input.reply_count);
  known('sentiment_score', input.sentiment_score);
  known('platform_created_at', input.platform_created_at);
  known('post_comment_id', input.post_comment_id);
  known('direction', input.direction);
  known('actor_type', input.actor_type);
  known('message_type', input.message_type);

  const { data, error } = await ownedDbRpc('merge_engagement_message', { p });
  if (error) {
    console.warn('[engagementNormalization] mergeMessage error', error.message);
    return null;
  }
  const merged = (Array.isArray(data) ? data[0] : data) as Partial<MergedMessage> | null | undefined;
  if (!merged?.id || !merged?.thread_id) {
    console.warn('[engagementNormalization] mergeMessage: the merge answered no row');
    return null;
  }
  const messageId = merged.id;
  const mergedThreadId = merged.thread_id;
  const platformCreatedAt = input.platform_created_at ?? new Date().toISOString();
  void (async () => {
    try {
      const { data: thread } = await ownedDbTable('engagement_threads')
        .select('organization_id')
        .eq('id', mergedThreadId)
        .maybeSingle();
      await ownedDbTable('conversation_memory_rebuild_queue')
        .upsert(
          {
            thread_id: mergedThreadId,
            organization_id: thread?.organization_id ?? null,
            latest_message_id: messageId,
            scheduled_at: new Date().toISOString(),
          },
          { onConflict: 'thread_id', ignoreDuplicates: false }
        );
      // Fire a BullMQ drain job immediately (200 ms debounce via fixed jobId).
      // If a drain is already queued/active, this is a no-op.
      try {
        await safeEnqueue(getConversationMemoryRebuildQueue(), 'conversation-memory-rebuild', 'rebuild', {}, {
          jobId: 'drain',
          delay: 200,
        });
      } catch {
        // Non-fatal — the safety-net cron handles any missed events
      }
      const { incrementReplyFollowup } = await import('./responsePerformanceService');
      await incrementReplyFollowup(mergedThreadId, platformCreatedAt);
    } catch (err) {
      console.warn('[engagementNormalization] enqueue conversation memory rebuild error', (err as Error)?.message);
    }
  })();

  return { id: messageId, thread_id: mergedThreadId };
}

/** The message id of mergeMessage (callers that do not need the thread). */
export async function insertMessage(input: NormalizedMessageInput): Promise<string | null> {
  return (await mergeMessage(input))?.id ?? null;
}

