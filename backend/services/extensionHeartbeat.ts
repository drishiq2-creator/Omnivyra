/**
 * THE extension heartbeat (extension_sessions.last_seen) - one writer for every signed extension call that proves a
 * session is alive (Agent E, 2026-11-28; coalescing + tenant cap: Agent D, 2026-11-29, SESSION-AVAILABILITY.md H-1..H-6).
 *
 *   - The product comes ONLY from the VERIFIED session token (ExtensionSessionPayload.product, bound into the signed
 *     token at redeem). It is never read from a body, header or query. An absent / unknown product is a LEGACY session
 *     (product NULL), exactly today's rows.
 *   - One row per (user, org, product): a user running both packages has two rows, so the engagement package's poll can
 *     never relabel (or keep alive) the Sales Navigator package's session, or the other way round.
 *   - The write is tenant-scoped by the session's own (user_id, org_id); nothing else is touched.
 *   - COALESCING (H-2): at most one write per (user, org, product) per HEARTBEAT_COALESCE_SECONDS. Layer 1 is in-process
 *     memory (no I/O); layer 2 is the UPDATE itself, which changes the row only when `last_seen` is NULL or at least
 *     HEARTBEAT_COALESCE_SECONDS old, or when the token's expiry is LATER than the one recorded (a re-paired session). It is keyed on the
 *     existing writer's key (user, org, product) - never an upsert by session_token - so no row this writer did not
 *     create is affected. A flood of signed calls therefore costs at most one row write per window per session.
 *   - TOKEN EXPIRY (unattended eligibility, register D-Q4): the row's existing `expires_at` records the expiry of the
 *     signed token that last heartbeated (it was a placeholder +24 h nobody read). No new column.
 *   - TENANT CAP (H-3): at most HEARTBEAT_ORG_INSERTS_PER_HOUR new rows per company per process; over it the insert is
 *     suppressed (counted, logged once per window). Updates are bounded by coalescing already.
 *   - The HTTP response never depends on any of this: the callers fire and forget, and this never throws.
 *   - DEPLOY ORDER: until 20270315000030 adds extension_sessions.product, a product-aware write fails with a missing-
 *     column error; the heartbeat then falls back to today's write (no product), so the platform-health badge never
 *     regresses.
 * No new table, registry or session store: this is the existing heartbeat row.
 */
import { ownedDbTable } from '../db/writeOwner';
import { isExtensionProduct, type ExtensionProduct } from './extensionSessionService';

export interface HeartbeatSession {
  readonly userId: string;
  readonly orgId: string;
  readonly product?: unknown;
  /** The VERIFIED token's expiry (ms since epoch). */
  readonly expiresAt?: unknown;
}

/** In-process coalescing state. One per table function (tests get a fresh one per double; production has one). */
export interface HeartbeatMemo {
  readonly writes: Map<string, { at: number; expiresAt: number | null }>;
  readonly orgInserts: Map<string, { windowStart: number; n: number; logged: boolean }>;
}

export interface ExtensionHeartbeatDeps {
  readonly table?: (name: string) => any;
  readonly now?: () => Date;
  /** Tests only: an explicit memo (default: the one bound to the table function). */
  readonly memo?: HeartbeatMemo;
}

export type HeartbeatOutcome = 'updated' | 'inserted' | 'coalesced' | 'suppressed' | 'legacy_fallback' | 'failed';

/** H-2: at most one write per (user, org, product) per this many seconds. See the freshness budget in the contract. */
export const HEARTBEAT_COALESCE_SECONDS = 30;
/** H-3: new heartbeat rows per company per process per hour. */
export const HEARTBEAT_ORG_INSERTS_PER_HOUR = 200;
/** Bound on the in-process memo (least recently written evicted first). */
export const HEARTBEAT_MEMO_MAX_ENTRIES = 5000;

/** PostgREST / Postgres answers for a column the table does not have (20270315000030 not applied yet). */
export function isMissingColumnError(error: unknown): boolean {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  return e.code === 'PGRST204' || e.code === '42703';
}
const isUniqueViolation = (error: unknown) => (error as { code?: unknown } | null)?.code === '23505';

/** The product a heartbeat records: only a product this server issues; anything else is legacy (null). */
export function heartbeatProduct(session: HeartbeatSession): ExtensionProduct | null {
  return isExtensionProduct(session?.product) ? session.product : null;
}

/** The token expiry the heartbeat records: a finite instant in the future, else null (the row's expiry is not moved). */
export function heartbeatTokenExpiry(session: HeartbeatSession, now: Date): number | null {
  const v = session?.expiresAt;
  return typeof v === 'number' && Number.isFinite(v) && v > now.getTime() ? v : null;
}

const memos = new WeakMap<object, HeartbeatMemo>();
function memoFor(table: object): HeartbeatMemo {
  let m = memos.get(table);
  if (!m) { m = { writes: new Map(), orgInserts: new Map() }; memos.set(table, m); }
  return m;
}
const memoKey = (s: HeartbeatSession, product: ExtensionProduct | null) => `${s.userId}\u0000${s.orgId}\u0000${product ?? ''}`;

function remember(memo: HeartbeatMemo, key: string, at: number, expiresAt: number | null) {
  memo.writes.delete(key);                      // re-insert = most recent last (Map keeps insertion order)
  memo.writes.set(key, { at, expiresAt });
  while (memo.writes.size > HEARTBEAT_MEMO_MAX_ENTRIES) {
    const oldest = memo.writes.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    memo.writes.delete(oldest);
  }
}

/** Layer 1: a write for this key within the window, for a token that expires no later than the recorded one. */
function coalescedInMemory(memo: HeartbeatMemo, key: string, nowMs: number, expiresAt: number | null): boolean {
  const e = memo.writes.get(key);
  if (!e) return false;
  if (nowMs < e.at || nowMs - e.at >= HEARTBEAT_COALESCE_SECONDS * 1000) return false;
  return expiresAt === null || (e.expiresAt !== null && expiresAt <= e.expiresAt);
}

/** H-3: may this company insert one more heartbeat row now? Counts the insert when it may. */
function takeOrgInsert(memo: HeartbeatMemo, orgId: string, nowMs: number): boolean {
  let c = memo.orgInserts.get(orgId);
  if (!c || nowMs - c.windowStart >= 3600_000 || nowMs < c.windowStart) {
    c = { windowStart: nowMs, n: 0, logged: false };
    memo.orgInserts.set(orgId, c);
  }
  if (c.n >= HEARTBEAT_ORG_INSERTS_PER_HOUR) {
    if (!c.logged) {
      c.logged = true;
      console.warn('[extensionHeartbeat] tenant heartbeat insert cap reached - further new rows suppressed this hour', { orgId });
    }
    return false;
  }
  c.n += 1;
  return true;
}

type WriteResult = { outcome: 'updated' | 'inserted' | 'coalesced' | 'suppressed' } | { error: unknown };

async function write(
  table: (n: string) => any, memo: HeartbeatMemo, session: HeartbeatSession, product: ExtensionProduct | null,
  withProduct: boolean, now: Date, expiresAt: number | null,
): Promise<WriteResult> {
  const nowTs = now.toISOString();
  const cutoff = new Date(now.getTime() - HEARTBEAT_COALESCE_SECONDS * 1000).toISOString();
  const expIso = expiresAt !== null ? new Date(expiresAt).toISOString() : null;
  const scoped = (q: any) => {
    let s = q.eq('user_id', session.userId).eq('org_id', session.orgId);
    if (withProduct) s = product === null ? s.is('product', null) : s.eq('product', product);
    return s;
  };
  // Layer 2: the row changes only when it is due (stale / never seen) or a LATER-expiring token took over.
  const due = `last_seen.is.null,last_seen.lte.${cutoff}${expIso ? `,expires_at.lt.${expIso}` : ''}`;
  const { data: updated, error: updErr } = await scoped(table('extension_sessions')
    .update({ last_seen: nowTs, updated_at: nowTs, ...(expIso ? { expires_at: expIso } : {}) }))
    .or(due)
    .select('id');
  if (updErr) return { error: updErr };
  if (Array.isArray(updated) && updated.length > 0) return { outcome: 'updated' };

  // Nothing was due: either a fresh row exists (another instance wrote it inside the window) or there is no row yet.
  const { data: existing, error: selErr } = await scoped(table('extension_sessions').select('id')).limit(1);
  if (selErr) return { error: selErr };
  if (Array.isArray(existing) && existing.length > 0) return { outcome: 'coalesced' };

  if (!takeOrgInsert(memo, session.orgId, now.getTime())) return { outcome: 'suppressed' };
  const token = withProduct && product ? `heartbeat:${session.userId}:${session.orgId}:${product}` : `heartbeat:${session.userId}:${session.orgId}`;
  const { error: insErr } = await table('extension_sessions').insert({
    user_id: session.userId,
    org_id: session.orgId,
    session_token: token,
    last_seen: nowTs,
    expires_at: expIso ?? new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    created_at: nowTs,
    updated_at: nowTs,
    ...(withProduct && product ? { product } : {}),
  });
  // a concurrent first heartbeat inserted the same deterministic token: the row exists and is fresh
  if (insErr) return isUniqueViolation(insErr) ? { outcome: 'coalesced' } : { error: insErr };
  return { outcome: 'inserted' };
}

/** Stamp the session's heartbeat (coalesced, tenant-capped). Never throws. */
export async function recordExtensionHeartbeat(session: HeartbeatSession, deps: ExtensionHeartbeatDeps = {}): Promise<HeartbeatOutcome> {
  try {
    if (!session || typeof session.userId !== 'string' || !session.userId || typeof session.orgId !== 'string' || !session.orgId) return 'failed';
    const table = deps.table ?? ownedDbTable;
    const memo = deps.memo ?? memoFor(table);
    const now = (deps.now ?? (() => new Date()))();
    const product = heartbeatProduct(session);
    const expiresAt = heartbeatTokenExpiry(session, now);
    const key = memoKey(session, product);
    if (coalescedInMemory(memo, key, now.getTime(), expiresAt)) return 'coalesced';

    const first = await write(table, memo, session, product, true, now, expiresAt);
    if ('outcome' in first) {
      if (first.outcome !== 'suppressed') remember(memo, key, now.getTime(), expiresAt);
      return first.outcome;
    }
    if (!isMissingColumnError(first.error)) return 'failed';
    // 20270315000030 not applied: today's write (no product column, no product filter), still coalesced
    const legacy = await write(table, memo, session, product, false, now, expiresAt);
    if (!('outcome' in legacy)) return 'failed';
    if (legacy.outcome !== 'suppressed') remember(memo, key, now.getTime(), expiresAt);
    return legacy.outcome === 'updated' || legacy.outcome === 'inserted' ? 'legacy_fallback' : legacy.outcome;
  } catch {
    return 'failed';
  }
}
