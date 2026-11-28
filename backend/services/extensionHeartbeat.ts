/**
 * THE extension heartbeat (extension_sessions.last_seen) - one writer for every signed extension call that proves a
 * session is alive (Agent E, 2026-11-28). Before this, the only writer was inline in pages/api/extension/commands.ts
 * and it did not record WHICH package the session belongs to, so the Control Tower could never prove a live
 * 'salesnav' session (salesNavEngineSelection.extensionSessionsPresence) and never chose the extension.
 *
 *   - The product comes ONLY from the VERIFIED session token (ExtensionSessionPayload.product, bound into the signed
 *     token at redeem). It is never read from a body, header or query. An absent / unknown product is a LEGACY session
 *     (product NULL), exactly today's rows.
 *   - One row per (user, org, product): a user running both packages has two rows, so the engagement package's poll can
 *     never relabel (or keep alive) the Sales Navigator package's session, or the other way round.
 *   - The write is tenant-scoped by the session's own (user_id, org_id); nothing else is touched.
 *   - DEPLOY ORDER: until 20270315000030 adds extension_sessions.product, a product-aware write fails with a missing-
 *     column error; the heartbeat then falls back to today's write (no product), so the platform-health badge never
 *     regresses. Best-effort: it never throws and never blocks the caller.
 * No new table, registry or session store: this is the existing heartbeat row.
 */
import { ownedDbTable } from '../db/writeOwner';
import { isExtensionProduct, type ExtensionProduct } from './extensionSessionService';

export interface HeartbeatSession { readonly userId: string; readonly orgId: string; readonly product?: unknown }

export interface ExtensionHeartbeatDeps {
  readonly table?: (name: string) => any;
  readonly now?: () => Date;
}

export type HeartbeatOutcome = 'updated' | 'inserted' | 'legacy_fallback' | 'failed';

/** PostgREST / Postgres answers for a column the table does not have (20270315000030 not applied yet). */
export function isMissingColumnError(error: unknown): boolean {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  return e.code === 'PGRST204' || e.code === '42703';
}

/** The product a heartbeat records: only a product this server issues; anything else is legacy (null). */
export function heartbeatProduct(session: HeartbeatSession): ExtensionProduct | null {
  return isExtensionProduct(session?.product) ? session.product : null;
}

const HEARTBEAT_ROW_TTL_MS = 24 * 60 * 60 * 1000;

async function write(
  table: (n: string) => any, session: HeartbeatSession, product: ExtensionProduct | null, withProduct: boolean, now: Date,
): Promise<{ outcome: 'updated' | 'inserted'; } | { error: unknown }> {
  const nowTs = now.toISOString();
  let upd = table('extension_sessions')
    .update({ last_seen: nowTs, updated_at: nowTs })
    .eq('user_id', session.userId)
    .eq('org_id', session.orgId);
  if (withProduct) upd = product === null ? upd.is('product', null) : upd.eq('product', product);
  const { data: updated, error: updErr } = await upd.select('id').limit(1);
  if (updErr) return { error: updErr };
  if (Array.isArray(updated) && updated.length > 0) return { outcome: 'updated' };
  // No row for this (user, org[, product]) yet: insert a minimal heartbeat row (the legacy token shape is unchanged).
  const token = withProduct && product ? `heartbeat:${session.userId}:${session.orgId}:${product}` : `heartbeat:${session.userId}:${session.orgId}`;
  const { error: insErr } = await table('extension_sessions').insert({
    user_id: session.userId,
    org_id: session.orgId,
    session_token: token,
    last_seen: nowTs,
    expires_at: new Date(now.getTime() + HEARTBEAT_ROW_TTL_MS).toISOString(),
    created_at: nowTs,
    updated_at: nowTs,
    ...(withProduct && product ? { product } : {}),
  });
  if (insErr) return { error: insErr };
  return { outcome: 'inserted' };
}

/** Stamp the session's heartbeat. Never throws. */
export async function recordExtensionHeartbeat(session: HeartbeatSession, deps: ExtensionHeartbeatDeps = {}): Promise<HeartbeatOutcome> {
  try {
    if (!session || typeof session.userId !== 'string' || !session.userId || typeof session.orgId !== 'string' || !session.orgId) return 'failed';
    const table = deps.table ?? ownedDbTable;
    const now = (deps.now ?? (() => new Date()))();
    const product = heartbeatProduct(session);
    const first = await write(table, session, product, true, now);
    if ('outcome' in first) return first.outcome;
    if (!isMissingColumnError(first.error)) return 'failed';
    // 20270315000030 not applied: today's write (no product column, no product filter)
    const legacy = await write(table, session, product, false, now);
    return 'outcome' in legacy ? 'legacy_fallback' : 'failed';
  } catch {
    return 'failed';
  }
}
