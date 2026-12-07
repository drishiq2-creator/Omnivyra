import { isDmMessageType } from './messageRoles';

export const ACTIONABLE_INBOX_LOOKBACK_DAYS = 60;
export const ACTIONABLE_INBOX_LOOKBACK_MS =
  ACTIONABLE_INBOX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
export const NEEDS_RESPONSE_VISIBLE_LIMIT = 10;

export type EngagementQueueThread = {
  latest_message_type?: string | null;
  latest_message_direction?: string | null;
  latest_message_author_self?: boolean | null;
  latest_message_time?: string | null;
  has_completed_outbound_action?: boolean | null;
  /**
   * Legacy field name kept for API compatibility. The value now means
   * "a confirmed outbound action covers the latest message", not pending.
   */
  has_pending_outbound_action?: boolean | null;
  unread_count?: number | null;
  priority_score?: number | null;
  triage_priority?: number | null;
};

function parseTimeMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function latestMessageFromSelf(thread: EngagementQueueThread): boolean {
  return thread.latest_message_direction === 'outgoing'
    || thread.latest_message_author_self === true;
}

export function hasConfirmedOutboundAction(thread: EngagementQueueThread): boolean {
  return thread.has_completed_outbound_action === true
    || thread.has_pending_outbound_action === true;
}

export function isWithinActionableWindow(
  thread: EngagementQueueThread,
  nowMs = Date.now(),
): boolean {
  const ts = parseTimeMs(thread.latest_message_time);
  if (ts === null) return true;
  return ts >= nowMs - ACTIONABLE_INBOX_LOOKBACK_MS;
}

export function isNeedsResponseThread(
  thread: EngagementQueueThread,
  nowMs = Date.now(),
): boolean {
  return isDmMessageType(thread.latest_message_type)
    && !latestMessageFromSelf(thread)
    && !hasConfirmedOutboundAction(thread)
    && isWithinActionableWindow(thread, nowMs);
}

/**
 * Owner 2026-12-07: "Reactions" = every stored reaction-like message_type, identical on all platforms. Writers:
 * 'comment' (every API comment normaliser, the extension comment route, bulk engagement, community channels);
 * 'reply' and 'mention' (the generic extension event route, extensionEventIngestionService normalizeEventType).
 * 'reaction' is read by ConversationView but no writer stores it, so it is not listed.
 */
export const REACTION_MESSAGE_TYPES: ReadonlySet<string> = new Set(['comment', 'reply', 'mention']);

export function isReactionMessageType(messageType: string | null | undefined): boolean {
  if (!messageType) return false;
  return REACTION_MESSAGE_TYPES.has(messageType.toString().toLowerCase());
}

export function isPeopleReactionThread(
  thread: EngagementQueueThread,
  nowMs = Date.now(),
): boolean {
  return isReactionMessageType(thread.latest_message_type)
    && !latestMessageFromSelf(thread)
    && !hasConfirmedOutboundAction(thread)
    && isWithinActionableWindow(thread, nowMs);
}

function compareThreadsForAction<T extends EngagementQueueThread>(a: T, b: T): number {
  const recencyA = parseTimeMs(a.latest_message_time) ?? 0;
  const recencyB = parseTimeMs(b.latest_message_time) ?? 0;
  if (recencyB !== recencyA) return recencyB - recencyA;

  const unreadA = (a.unread_count ?? 0) > 0 ? 1 : 0;
  const unreadB = (b.unread_count ?? 0) > 0 ? 1 : 0;
  if (unreadB !== unreadA) return unreadB - unreadA;

  const urgencyA = a.triage_priority ?? a.priority_score ?? 0;
  const urgencyB = b.triage_priority ?? b.priority_score ?? 0;
  return urgencyB - urgencyA;
}

export function sortThreadsForAction<T extends EngagementQueueThread>(items: T[]): T[] {
  return [...items].sort(compareThreadsForAction);
}

export function selectNeedsResponseThreads<T extends EngagementQueueThread>(
  items: T[],
  nowMs = Date.now(),
): T[] {
  return sortThreadsForAction(items.filter((thread) => isNeedsResponseThread(thread, nowMs)));
}

export function selectPeopleReactionThreads<T extends EngagementQueueThread>(
  items: T[],
  nowMs = Date.now(),
): T[] {
  return sortThreadsForAction(items.filter((thread) => isPeopleReactionThread(thread, nowMs)));
}

// =====================================================================
// "Seen" (owner 2026-12-07): company-wide, recorded by a company admin's view
// =====================================================================
// A thread counts as seen the first time it is displayed to a company admin on /engagement. The record is per
// (company, thread, LATEST MESSAGE): a new message from the other party is a new key, so it is shown again and its
// clock starts again. Storage: engagement_thread_seen (server route /api/engagement/thread-seen).
//   - Message seen and not replied ("skipped"): stays SKIPPED_MESSAGE_VISIBLE_MS from first_seen_at, then drops out.
//   - Reaction seen and not responded: not shown again in any later view (it stays in the view that first showed it).
// Fail safe: no seen answer (table absent, read error, not loaded yet) never hides anything.

export const SKIPPED_MESSAGE_VISIBLE_MS = 2 * 24 * 60 * 60 * 1000;

export type QueueKind = 'message' | 'reaction';

export function queueKindOf(thread: Pick<EngagementQueueThread, 'latest_message_type'>): QueueKind | null {
  if (isDmMessageType(thread.latest_message_type)) return 'message';
  if (isReactionMessageType(thread.latest_message_type)) return 'reaction';
  return null;
}

/** The latest-message part of the seen key: its id when known, else its time; null when neither exists. */
export function seenKeyOf(thread: { latest_message_id?: string | null; latest_message_time?: string | null }): string | null {
  const id = (thread.latest_message_id ?? '').toString().trim();
  if (id) return `id:${id}`;
  const time = (thread.latest_message_time ?? '').toString().trim();
  if (time) return `time:${time}`;
  return null;
}

export type ThreadSeenState = {
  /** When a company admin first saw THIS latest message (server time), or null when never. */
  firstSeenAt: string | null;
  /** True when the record existed before the current page view first loaded it. */
  seenBeforeThisView: boolean;
};

export function hiddenBySeen(kind: QueueKind, seen: ThreadSeenState | undefined, nowMs = Date.now()): boolean {
  if (!seen) return false;
  if (kind === 'reaction') return seen.seenBeforeThisView === true;
  const firstSeenMs = parseTimeMs(seen.firstSeenAt);
  if (firstSeenMs === null) return false;
  return nowMs - firstSeenMs >= SKIPPED_MESSAGE_VISIBLE_MS;
}
