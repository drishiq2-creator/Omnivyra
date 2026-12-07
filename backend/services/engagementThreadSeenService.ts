/**
 * Engagement "seen" (owner queue rules 2026-12-07) - storage side. Rules: lib/engagement/queueRules.ts (hiddenBySeen).
 *
 * Table engagement_thread_seen (migration 20270316000070_engagement_thread_seen.sql, NOT applied yet): one write-once row
 * per (organization_id, thread_id, latest_message_key). Fail safe in both directions:
 *   - a failed or impossible read (table absent, any error) answers available:false and NO rows: nothing is hidden;
 *   - a failed write is logged and reported (record_error), never treated as seen.
 * Only an active COMPANY_ADMIN of the company records (rbacService.getUserRole: active membership; a role-read error
 * answers no role, so nothing is recorded), and only for threads that belong to the company.
 */
import { ownedDbTable } from '../db/writeOwner';
import { getUserRole, Role } from './rbacService';

export const THREAD_SEEN_TABLE = 'engagement_thread_seen';
export const THREAD_SEEN_MAX_ITEMS = 600;

export type SeenKind = 'message' | 'reaction';
export type SeenItem = { thread_id: string; seen_key: string; kind: SeenKind };
export type SeenRow = { thread_id: string; seen_key: string; first_seen_at: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSeenRequest(body: unknown):
  | { ok: true; organizationId: string; record: boolean; items: SeenItem[] }
  | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const organizationId = typeof b.organization_id === 'string' ? b.organization_id.trim() : '';
  if (!organizationId) return { ok: false, error: 'organization_id is required' };
  if (!Array.isArray(b.threads)) return { ok: false, error: 'threads must be an array' };
  if (b.threads.length > THREAD_SEEN_MAX_ITEMS) return { ok: false, error: `at most ${THREAD_SEEN_MAX_ITEMS} threads` };
  const items: SeenItem[] = [];
  for (const raw of b.threads) {
    const t = (raw ?? {}) as Record<string, unknown>;
    const threadId = typeof t.thread_id === 'string' ? t.thread_id.trim() : '';
    const seenKey = typeof t.seen_key === 'string' ? t.seen_key : '';
    const kind = t.kind;
    if (!UUID_RE.test(threadId)) return { ok: false, error: 'thread_id must be a uuid' };
    if (seenKey.length < 4 || seenKey.length > 300) return { ok: false, error: 'seen_key must be 4-300 characters' };
    if (kind !== 'message' && kind !== 'reaction') return { ok: false, error: 'kind must be message or reaction' };
    items.push({ thread_id: threadId, seen_key: seenKey, kind });
  }
  return { ok: true, organizationId, record: b.record === true, items };
}

export async function readThreadSeen(organizationId: string, items: SeenItem[]): Promise<{ available: boolean; rows: SeenRow[] }> {
  if (items.length === 0) return { available: true, rows: [] };
  const threadIds = Array.from(new Set(items.map((i) => i.thread_id)));
  const wanted = new Set(items.map((i) => `${i.thread_id}|${i.seen_key}`));
  try {
    const { data, error } = await ownedDbTable(THREAD_SEEN_TABLE)
      .select('thread_id, latest_message_key, first_seen_at')
      .eq('organization_id', organizationId)
      .in('thread_id', threadIds);
    if (error) {
      console.warn('[engagement/thread-seen] read failed; treating every thread as not seen', { code: (error as { code?: string }).code ?? null, message: error.message });
      return { available: false, rows: [] };
    }
    const rows: SeenRow[] = [];
    for (const r of (data ?? []) as Array<{ thread_id: string; latest_message_key: string; first_seen_at: string }>) {
      if (wanted.has(`${r.thread_id}|${r.latest_message_key}`)) {
        rows.push({ thread_id: r.thread_id, seen_key: r.latest_message_key, first_seen_at: r.first_seen_at });
      }
    }
    return { available: true, rows };
  } catch (err) {
    console.warn('[engagement/thread-seen] read threw; treating every thread as not seen', { message: (err as Error)?.message });
    return { available: false, rows: [] };
  }
}

export async function isCompanyAdmin(userId: string, organizationId: string): Promise<boolean> {
  if (!userId || !organizationId) return false;
  try {
    const { role } = await getUserRole(userId, organizationId);
    return role === Role.COMPANY_ADMIN;
  } catch {
    return false;
  }
}

/**
 * Records first-seen rows for keys not already seen, for threads of THIS company only. Returns how many rows were
 * sent for insert (already-seen keys are never re-sent, so first_seen_at never moves) or an error flag.
 */
export async function recordThreadSeen(input: {
  organizationId: string;
  userId: string;
  items: SeenItem[];
  alreadySeen: SeenRow[];
}): Promise<{ recorded: number; error: boolean }> {
  const { organizationId, userId, items, alreadySeen } = input;
  const seen = new Set(alreadySeen.map((r) => `${r.thread_id}|${r.seen_key}`));
  const pending = new Map<string, SeenItem>();
  for (const i of items) {
    const k = `${i.thread_id}|${i.seen_key}`;
    if (!seen.has(k) && !pending.has(k)) pending.set(k, i);
  }
  if (pending.size === 0) return { recorded: 0, error: false };
  try {
    const threadIds = Array.from(new Set(Array.from(pending.values()).map((i) => i.thread_id)));
    const { data: owned, error: ownedError } = await ownedDbTable('engagement_threads')
      .select('id')
      .eq('organization_id', organizationId)
      .in('id', threadIds);
    if (ownedError) {
      console.warn('[engagement/thread-seen] thread ownership read failed; nothing recorded', { message: ownedError.message });
      return { recorded: 0, error: true };
    }
    const ownedIds = new Set(((owned ?? []) as Array<{ id: string }>).map((r) => r.id));
    const rows = Array.from(pending.values())
      .filter((i) => ownedIds.has(i.thread_id))
      .map((i) => ({
        organization_id: organizationId,
        thread_id: i.thread_id,
        latest_message_key: i.seen_key,
        queue_kind: i.kind,
        first_seen_by: userId,
      }));
    if (rows.length === 0) return { recorded: 0, error: false };
    const { error } = await ownedDbTable(THREAD_SEEN_TABLE)
      .upsert(rows, { onConflict: 'organization_id,thread_id,latest_message_key', ignoreDuplicates: true });
    if (error) {
      console.warn('[engagement/thread-seen] record failed; the threads stay not seen', { message: error.message, count: rows.length });
      return { recorded: 0, error: true };
    }
    return { recorded: rows.length, error: false };
  } catch (err) {
    console.warn('[engagement/thread-seen] record threw; the threads stay not seen', { message: (err as Error)?.message });
    return { recorded: 0, error: true };
  }
}
