/**
 * Agent D (2026-11-29) - an in-memory stand-in for the tables and the commit function the outreach safeguard uses
 * (outreach_recipient_sends / outreach_recipient_policies / community_ai_actions / engagement_*), shaped like the
 * PostgREST builder the code calls through ownedDbTable / ownedDbRpc. The commit mirrors
 * outreach_recipient_send_commit (20270315000110) rule for rule; the REAL function is proven on PostgreSQL in
 * backend/tests/realschema/outreach_recipient_safeguard.test.ts. `naiveCommit` drops the conflict check (the
 * read-then-insert shape) so a concurrency test can show it detects the race (failing control).
 */
import { randomUUID } from 'crypto';

export type Row = Record<string, any>;

export const fakeDb = {
  tables: {} as Record<string, Row[]>,
  failures: {} as Record<string, { message: string }>,
  rpcFailure: null as null | { message: string },
  naiveCommit: false,
  /** every table read, in order (what a gate consulted) */
  queried: [] as string[],
  now: () => Date.now(),
};

export function resetFakeDb(): void {
  fakeDb.tables = {
    outreach_recipient_sends: [], outreach_recipient_policies: [], community_ai_actions: [],
    engagement_threads: [], engagement_messages: [], engagement_authors: [], social_accounts: [],
  };
  fakeDb.failures = {};
  fakeDb.rpcFailure = null;
  fakeDb.naiveCommit = false;
  fakeDb.queried = [];
  fakeDb.now = () => Date.now();
}
resetFakeDb();

const tick = () => new Promise<void>((r) => setImmediate(r));

export function fakeTable(table: string): any {
  const preds: Array<(r: Row) => boolean> = [];
  let orderBy: { col: string; asc: boolean } | null = null;
  let max: number | null = null;
  const rows = () => {
    let out = (fakeDb.tables[table] ?? []).filter((r) => preds.every((p) => p(r)));
    if (orderBy) {
      const { col, asc } = orderBy;
      out = [...out].sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : String(a[col] ?? '') > String(b[col] ?? '') ? 1 : 0) * (asc ? 1 : -1));
    }
    return max == null ? out : out.slice(0, max);
  };
  let patch: Row | null = null;
  const run = async (single: boolean) => {
    await tick();
    fakeDb.queried.push(table);
    const f = fakeDb.failures[table];
    if (f) return { data: null, error: f };
    const hits = rows();
    if (patch) for (const hit of single ? hits.slice(0, 1) : hits) Object.assign(hit, patch);
    const r = hits.map((x) => ({ ...x }));
    return { data: single ? r[0] ?? null : r, error: null };
  };
  const b: any = {
    select: () => b,
    update: (p: Row) => { patch = p; return b; },
    eq: (c: string, v: unknown) => { preds.push((r) => r[c] === v); return b; },
    is: (c: string, v: unknown) => { preds.push((r) => (r[c] ?? null) === v); return b; },
    in: (c: string, v: unknown[]) => { preds.push((r) => v.includes(r[c])); return b; },
    gt: (c: string, v: string) => { preds.push((r) => String(r[c]) > v); return b; },
    overlaps: (c: string, v: unknown[]) => { preds.push((r) => Array.isArray(r[c]) && r[c].some((k: unknown) => v.includes(k))); return b; },
    order: (c: string, o?: { ascending?: boolean }) => { orderBy = { col: c, asc: o?.ascending !== false }; return b; },
    limit: (n: number) => { max = n; return b; },
    // metrics / logs written by collaborators of the code under test: recorded, never read back
    insert: (row: Row | Row[]) => {
      (fakeDb.tables[table] ??= []).push(...(Array.isArray(row) ? row : [row]));
      const done: any = { select: () => done, maybeSingle: async () => ({ data: null, error: null }), single: async () => ({ data: null, error: null }),
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok, ko) };
      return done;
    },
    maybeSingle: () => run(true),
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => run(false).then(ok, ko),
  };
  return b;
}

/** outreach_recipient_send_commit, rule for rule (no lock needed: JS is single-threaded between awaits). */
export async function fakeRpc(fn: string, a: Record<string, any>): Promise<{ data: unknown; error: unknown }> {
  await tick();
  if (fn !== 'outreach_recipient_send_commit') return { data: null, error: { message: `unknown rpc ${fn}` } };
  if (fakeDb.rpcFailure) return { data: null, error: fakeDb.rpcFailure };
  const t = fakeDb.tables.outreach_recipient_sends;
  const nowIso = new Date(fakeDb.now()).toISOString();
  const keys = [...new Set(a.p_recipient_keys as string[])].sort();
  for (const r of t) {
    if (r.organization_id === a.p_organization_id && r.decision === 'allowed' && r.released_at == null
        && (a.p_release_action_ids ?? []).includes(r.action_id) && r.action_id !== a.p_action_id) {
      r.released_at = nowIso; r.release_reason = 'action_not_sent';
    }
  }
  const insert = (decision: string) => t.push({
    id: randomUUID(), organization_id: a.p_organization_id, channel: a.p_channel, action_id: a.p_action_id, recipient_keys: keys,
    message_hash: a.p_message_hash, source: a.p_source, decision, code: a.p_code, created_at: nowIso, released_at: null, release_reason: null,
  });
  if (a.p_decision === 'refused') { insert('refused'); return { data: [{ outcome: 'refusal_recorded', conflict_action_id: null }], error: null }; }
  const live = (r: Row) => r.organization_id === a.p_organization_id && r.decision === 'allowed' && r.released_at == null;
  if (t.some((r) => live(r) && r.action_id === a.p_action_id)) return { data: [{ outcome: 'already_reserved', conflict_action_id: null }], error: null };
  if (!fakeDb.naiveCommit) {
    const since = fakeDb.now() - a.p_lookback_seconds * 1000;
    const conflict = t.filter((r) => live(r) && r.channel === a.p_channel && r.action_id !== a.p_action_id
      && Date.parse(r.created_at) > since && r.recipient_keys.some((k: string) => keys.includes(k))
      && !(a.p_seen_action_ids ?? []).includes(r.action_id)).sort((x, y) => (x.created_at < y.created_at ? 1 : -1))[0];
    if (conflict) return { data: [{ outcome: 'conflict', conflict_action_id: conflict.action_id }], error: null };
  }
  insert('allowed');
  return { data: [{ outcome: 'reserved', conflict_action_id: null }], error: null };
}

/** The send ledger's live reservations (what counts). */
export const liveReservations = (org?: string) =>
  fakeDb.tables.outreach_recipient_sends.filter((r) => r.decision === 'allowed' && r.released_at == null && (!org || r.organization_id === org));

/** Put (or update) a community_ai_actions row the way the executor / extension result would leave it. */
export function setActionRow(row: Row): void {
  const t = fakeDb.tables.community_ai_actions;
  const hit = t.find((r) => r.id === row.id);
  if (hit) Object.assign(hit, row); else t.push({ skip_reason: null, execution_result: null, dispatch_lease_id: null, dispatch_lease_expires_at: null, ...row });
}
