/**
 * Threads reply normaliser (HP-3 / TH-01).
 *
 * Pure functions: Threads reply objects (GET /{media-id}/replies or
 * /{media-id}/conversation, graph.threads.net v1.0) -> the normalised comment
 * shape the engagement ingestion persists.
 *
 * Two layers, so BOTH ingestion paths can share it:
 *   - normaliseThreadsReply(reply, rootPostId): source-agnostic. It does not
 *     know or care whether the root post came from scheduled_posts (Omnivyra
 *     published it) or from native-post discovery (published in Threads).
 *   - normaliseThreadsCommentsForScheduledPost(...): the IngestCommentRow
 *     mapping used by the scheduled-post dispatch in
 *     engagementIngestionService.normalizeCommentsForPlatform (seam owned by
 *     SOCIAL-3E; this file only exports the function).
 *
 * Rules (fixture-backed, see threadsCommentNormaliser.test.ts):
 *   - a reply without an id is dropped (nothing can be upserted or replied to);
 *   - duplicate ids collapse to the first occurrence;
 *   - a reply with no text (image/video-only) keeps content '' and its
 *     media_type; it is never dropped;
 *   - counts the provider does not return are left undefined, never invented
 *     (Threads replies carry `has_replies`, not a count, and no like count);
 *   - hidden/blocked/restricted replies are kept with their hide_status so the
 *     product decides what to show; nothing is silently discarded;
 *   - a timestamp that does not parse becomes null, never "now".
 */

import type { IngestCommentRow } from '../engagementIngestionService';

/** Fields requested from the Threads replies/conversation endpoints. */
export const THREADS_REPLY_FIELDS = [
  'id',
  'text',
  'username',
  'permalink',
  'timestamp',
  'media_type',
  'has_replies',
  'is_reply',
  'is_reply_owned_by_me',
  'replied_to',
  'root_post',
  'hide_status',
] as const;

/** Threads reply object as returned by the API (every field optional: the API omits fields it cannot show). */
export type ThreadsReplyObject = {
  id?: unknown;
  text?: unknown;
  username?: unknown;
  permalink?: unknown;
  timestamp?: unknown;
  media_type?: unknown;
  has_replies?: unknown;
  is_reply?: unknown;
  is_reply_owned_by_me?: unknown;
  replied_to?: { id?: unknown } | null;
  root_post?: { id?: unknown } | null;
  hide_status?: unknown;
};

/** hide_status values documented by Meta (replies-and-conversations, read 2026-12-09). */
const HIDDEN_STATUSES = new Set(['HIDDEN', 'COVERED', 'BLOCKED', 'RESTRICTED']);

export type ThreadsNormalisedReply = {
  platform: 'threads';
  platform_comment_id: string;
  /** The root post the reply belongs to (the reply's root_post, else the caller's rootPostId; null when neither is known). */
  root_platform_post_id: string | null;
  /** Direct parent (a post or another reply); null when the provider did not say. */
  parent_platform_id: string | null;
  /** True when the direct parent is not the root post (a reply to a reply). */
  is_nested: boolean;
  author_name: string;
  author_username: string | null;
  author_profile_url: string | null;
  content: string;
  media_type: string | null;
  permalink: string | null;
  platform_created_at: string | null;
  has_replies: boolean | null;
  /** The connected account wrote this reply (provider-stated; null when absent). */
  is_own_reply: boolean | null;
  hide_status: string | null;
  is_hidden: boolean;
};

const nonEmptyString = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const idOf = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return nonEmptyString(v);
};

/** Threads usernames are letters, digits, '.' and '_' (max 30). Anything else is not used to build a URL. */
const SAFE_USERNAME = /^[A-Za-z0-9._]{1,30}$/;

/**
 * Meta returns "2023-10-17T05:42:03+0000" (no colon in the offset), which
 * Date.parse does not accept in every engine. Normalise the offset first.
 */
export function parseThreadsTimestamp(value: unknown): string | null {
  const s = nonEmptyString(value);
  if (!s) return null;
  const fixed = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(fixed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** One reply -> the source-agnostic normalised row, or null when it has no id. */
export function normaliseThreadsReply(
  reply: ThreadsReplyObject | null | undefined,
  rootPostId?: string | null,
): ThreadsNormalisedReply | null {
  if (!reply || typeof reply !== 'object') return null;
  const id = idOf(reply.id);
  if (!id) return null;
  const root = idOf(reply.root_post?.id) ?? nonEmptyString(rootPostId);

  const parent = idOf(reply.replied_to?.id);
  const username = nonEmptyString(reply.username);
  const safeUsername = username && SAFE_USERNAME.test(username) ? username : null;
  const hideStatus = nonEmptyString(reply.hide_status);

  return {
    platform: 'threads',
    platform_comment_id: id,
    root_platform_post_id: root,
    parent_platform_id: parent,
    is_nested: parent !== null && root !== null && parent !== root,
    author_name: username ?? 'Unknown',
    author_username: username,
    author_profile_url: safeUsername ? `https://www.threads.com/@${safeUsername}` : null,
    content: typeof reply.text === 'string' ? reply.text : '',
    media_type: nonEmptyString(reply.media_type),
    permalink: nonEmptyString(reply.permalink),
    platform_created_at: parseThreadsTimestamp(reply.timestamp),
    has_replies: typeof reply.has_replies === 'boolean' ? reply.has_replies : null,
    is_own_reply: typeof reply.is_reply_owned_by_me === 'boolean' ? reply.is_reply_owned_by_me : null,
    hide_status: hideStatus,
    is_hidden: hideStatus !== null && HIDDEN_STATUSES.has(hideStatus),
  };
}

/** A provider page ({ data: [...] }) or a bare array -> normalised rows, deduplicated by id. */
export function normaliseThreadsReplies(raw: unknown, rootPostId?: string | null): ThreadsNormalisedReply[] {
  const data = Array.isArray(raw) ? raw : (raw as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: ThreadsNormalisedReply[] = [];
  for (const item of data) {
    const row = normaliseThreadsReply(item as ThreadsReplyObject, rootPostId);
    if (!row || seen.has(row.platform_comment_id)) continue;
    seen.add(row.platform_comment_id);
    out.push(row);
  }
  return out;
}

/**
 * Scheduled-post ingestion mapping (same signature as the other normalisers
 * in engagementIngestionService.normalizeCommentsForPlatform).
 * `rootPostId` (optional) is the scheduled post's platform_post_id; the
 * IngestCommentRow shape does not store it, so the 3-argument dispatch works.
 */
export function normaliseThreadsCommentsForScheduledPost(
  scheduledPostId: string,
  platform: string,
  raw: unknown,
  rootPostId?: string | null,
): IngestCommentRow[] {
  return normaliseThreadsReplies(raw, rootPostId).map((r) => ({
    scheduled_post_id: scheduledPostId,
    platform_comment_id: r.platform_comment_id,
    platform,
    author_name: r.author_name.slice(0, 255),
    author_username: r.author_username,
    author_profile_url: r.author_profile_url,
    author_avatar_url: null,
    content: r.content,
    platform_created_at: r.platform_created_at,
  }));
}
