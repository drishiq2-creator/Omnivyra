/**
 * Agent D - 20270315000110 outreach_recipient_sends / outreach_recipient_send_commit on REAL PostgreSQL.
 *
 *   - CONCURRENCY (the atomic half): N separate sessions reserving different actions for ONE person -> exactly one
 *     'reserved', the rest 'conflict' (the per-key advisory lock + the unseen-reservation check). CONTROL: N different
 *     persons at once all reserve (the refusal is per person, not global);
 *   - the same action from N sessions reserves ONCE (already_reserved; the partial unique index holds one live row);
 *   - a reservation the caller proved unsent is released and stops counting (CONTROL: without the release it conflicts);
 *   - tenant isolation: tenant B is never held by tenant A's reservation for identical keys;
 *   - a refusal is an audit row that never counts;
 *   - invalid arguments are refused (22023); a raw identifier can never be stored (CHECK);
 *   - END TO END over the real schema: N concurrent checkOutreachSafeguard calls (each in its own session, the real
 *     queries, the real function) for equivalent DMs to one person -> one allowed; then the confirmed send makes the
 *     next equivalent DM DUPLICATE_MESSAGE;
 *   - grants: anon / authenticated can neither execute nor read; service_role executes and reads but cannot write the
 *     ledger directly.
 * Rows are written under fresh random org ids (the function COMMITs on its own) and deleted afterwards.
 */
import { Client } from 'pg';
import { randomUUID, createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { db } from './setup';

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => (global as any).__orsTable(t),
  ownedDbRpc: (fn: string, a: Record<string, unknown>) => (global as any).__orsRpc(fn, a),
}));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: async () => undefined }));

import { checkOutreachSafeguard } from '../../services/outreachSafeguard/outreachSafeguard';

const url = process.env.W6_DB_URL as string;
const orgs: string[] = [];
const newOrg = () => { const o = randomUUID(); orgs.push(o); return o; };
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const HASH = hex('message');

async function sessions(n: number): Promise<Client[]> {
  const cs = Array.from({ length: n }, () => new Client({ connectionString: url }));
  await Promise.all(cs.map((c) => c.connect()));
  return cs;
}
const end = (cs: Client[]) => Promise.all(cs.map((c) => c.end().catch(() => undefined)));

type Commit = { org: string; action?: string; keys: string[]; decision?: 'allowed' | 'refused'; seen?: string[]; release?: string[] };
const commit = (c: Client | typeof db, x: Commit) => c.query(
  `SELECT * FROM public.outreach_recipient_send_commit($1::uuid, 'linkedin', $2::uuid, $3::text[], $4, 'manual', $5, $6, $7::uuid[], $8::uuid[], 2592000)`,
  [x.org, x.action ?? randomUUID(), x.keys, HASH, x.decision ?? 'allowed', x.decision === 'refused' ? 'DUPLICATE_MESSAGE' : 'ALLOWED_FIRST_CONTACT', x.seen ?? [], x.release ?? []],
).then((r) => r.rows[0] as { outcome: string; conflict_action_id: string | null });
const live = async (org: string) => (await db.query(
  `SELECT action_id FROM public.outreach_recipient_sends WHERE organization_id = $1 AND decision = 'allowed' AND released_at IS NULL`, [org])).rows;

// ── a PostgREST-shaped adapter over one pg session (only the calls the safeguard makes) ─────────────────────────────
function pgTable(c: Client, table: string): any {
  const where: string[] = []; const params: unknown[] = []; let order = ''; let lim = ''; let cols = '*';
  const p = (v: unknown, cast: string) => { params.push(v); return `$${params.length}::${cast}`; };
  const run = async (single: boolean) => {
    try {
      const sql = `SELECT ${cols} FROM public.${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${order}${lim}`;
      const r = await c.query(sql, params);
      const rows = r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));
      return { data: single ? rows[0] ?? null : rows, error: null };
    } catch (e: any) { return { data: null, error: { message: e.message } }; }
  };
  const b: any = {
    select: (s?: string) => { cols = s && s.trim() ? s : '*'; return b; },
    eq: (col: string, v: unknown) => { where.push(`${col}::text = ${p(String(v), 'text')}`); return b; },
    is: (col: string, v: null) => { where.push(v === null ? `${col} IS NULL` : 'false'); return b; },
    in: (col: string, v: unknown[]) => { where.push(`${col}::text = ANY(${p(v.map(String), 'text[]')})`); return b; },
    gt: (col: string, v: string) => { where.push(`${col} > ${p(v, 'timestamptz')}`); return b; },
    overlaps: (col: string, v: string[]) => { where.push(`${col} && ${p(v, 'text[]')}`); return b; },
    order: (col: string, o?: { ascending?: boolean }) => { order = ` ORDER BY ${col} ${o?.ascending === false ? 'DESC' : 'ASC'}`; return b; },
    limit: (n: number) => { lim = ` LIMIT ${Math.trunc(n)}`; return b; },
    maybeSingle: () => run(true),
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => run(false).then(ok, ko),
  };
  return b;
}
async function pgRpc(c: Client, fn: string, a: Record<string, any>) {
  if (fn !== 'outreach_recipient_send_commit') return { data: null, error: { message: 'unknown rpc' } };
  try {
    const r = await c.query(
      `SELECT * FROM public.outreach_recipient_send_commit(p_organization_id => $1::uuid, p_channel => $2, p_action_id => $3::uuid,
         p_recipient_keys => $4::text[], p_message_hash => $5, p_source => $6, p_decision => $7, p_code => $8,
         p_seen_action_ids => $9::uuid[], p_release_action_ids => $10::uuid[], p_lookback_seconds => $11::integer)`,
      [a.p_organization_id, a.p_channel, a.p_action_id, a.p_recipient_keys, a.p_message_hash, a.p_source, a.p_decision, a.p_code,
        a.p_seen_action_ids, a.p_release_action_ids, a.p_lookback_seconds]);
    return { data: r.rows, error: null };
  } catch (e: any) { return { data: null, error: { message: e.message } }; }
}
const bind = (c: Client) => { (global as any).__orsTable = (t: string) => pgTable(c, t); (global as any).__orsRpc = (fn: string, a: any) => pgRpc(c, fn, a); };

afterAll(async () => {
  if (!orgs.length) return;
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('DELETE FROM public.outreach_recipient_sends WHERE organization_id = ANY($1::uuid[])', [orgs]);
    await c.query('DELETE FROM public.outreach_recipient_policies WHERE organization_id = ANY($1::uuid[])', [orgs]);
    await c.query('DELETE FROM public.community_ai_actions WHERE organization_id = ANY($1::uuid[])', [orgs]);
  } finally { await c.end(); }
});

describe('outreach_recipient_send_commit (real PostgreSQL)', () => {
  it('12 sessions, 12 different actions, ONE person: exactly one reserved, 11 conflict', async () => {
    const org = newOrg(); const key = hex(`p-${org}`);
    const cs = await sessions(12);
    try {
      const out = await Promise.all(cs.map((c) => commit(c, { org, keys: [key] })));
      expect(out.filter((o) => o.outcome === 'reserved')).toHaveLength(1);
      expect(out.filter((o) => o.outcome === 'conflict')).toHaveLength(11);
      expect(await live(org)).toHaveLength(1);
    } finally { await end(cs); }
  });

  it('CONTROL: 12 sessions for 12 DIFFERENT persons all reserve', async () => {
    const org = newOrg();
    const cs = await sessions(12);
    try {
      const out = await Promise.all(cs.map((c, i) => commit(c, { org, keys: [hex(`p-${org}-${i}`)] })));
      expect(out.every((o) => o.outcome === 'reserved')).toBe(true);
    } finally { await end(cs); }
  });

  it('overlapping key sets (person + thread) from opposite orders: one reserved, no deadlock', async () => {
    const org = newOrg(); const k1 = hex(`a-${org}`); const k2 = hex(`b-${org}`);
    const cs = await sessions(8);
    try {
      const out = await Promise.all(cs.map((c, i) => commit(c, { org, keys: i % 2 ? [k1, k2] : [k2, k1] })));
      expect(out.filter((o) => o.outcome === 'reserved')).toHaveLength(1);
    } finally { await end(cs); }
  });

  it('the same action from 8 sessions reserves once', async () => {
    const org = newOrg(); const action = randomUUID(); const key = hex(`s-${org}`);
    const cs = await sessions(8);
    try {
      const out = await Promise.all(cs.map((c) => commit(c, { org, action, keys: [key] })));
      expect(out.filter((o) => o.outcome === 'reserved')).toHaveLength(1);
      expect(out.filter((o) => o.outcome === 'already_reserved')).toHaveLength(7);
      expect(await live(org)).toHaveLength(1);
    } finally { await end(cs); }
  });

  it('a released (proven-unsent) reservation stops counting; CONTROL: unreleased it conflicts', async () => {
    const org = newOrg(); const key = hex(`r-${org}`); const a = randomUUID();
    expect((await commit(db, { org, action: a, keys: [key] })).outcome).toBe('reserved');
    expect((await commit(db, { org, keys: [key] })).outcome).toBe('conflict');
    expect((await commit(db, { org, keys: [key], release: [a] })).outcome).toBe('reserved');
    const { rows } = await db.query('SELECT release_reason FROM public.outreach_recipient_sends WHERE action_id = $1', [a]);
    expect(rows[0].release_reason).toBe('action_not_sent');
  });

  it('a seen reservation is not a conflict (the caller decided over it)', async () => {
    const org = newOrg(); const key = hex(`v-${org}`); const a = randomUUID();
    await commit(db, { org, action: a, keys: [key] });
    expect((await commit(db, { org, keys: [key], seen: [a] })).outcome).toBe('reserved');
  });

  it('tenant isolation: identical keys in another tenant never conflict', async () => {
    const orgA = newOrg(); const orgB = newOrg(); const key = hex('same-person-everywhere');
    expect((await commit(db, { org: orgA, keys: [key] })).outcome).toBe('reserved');
    expect((await commit(db, { org: orgB, keys: [key] })).outcome).toBe('reserved');
    expect((await commit(db, { org: orgA, keys: [key] })).outcome).toBe('conflict');
  });

  it('a refusal is recorded as audit and never counts', async () => {
    const org = newOrg(); const key = hex(`f-${org}`);
    expect((await commit(db, { org, keys: [key], decision: 'refused' })).outcome).toBe('refusal_recorded');
    expect((await commit(db, { org, keys: [key] })).outcome).toBe('reserved');
  });

  it('invalid arguments are refused (22023); a raw identifier can never be stored (CHECK)', async () => {
    const org = newOrg();
    await expect(commit(db, { org, keys: ['https://www.linkedin.com/in/someone'] })).rejects.toMatchObject({ code: '22023' });
    await expect(commit(db, { org, keys: [] })).rejects.toMatchObject({ code: '22023' });
    await expect(db.query(
      `INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code)
       VALUES ($1, 'linkedin', gen_random_uuid(), ARRAY['jane@example.com'], $2, 'manual', 'allowed', 'ALLOWED')`, [org, HASH],
    )).rejects.toMatchObject({ code: '23514' });
  });
});

describe('checkOutreachSafeguard end to end over the real schema', () => {
  const dm = (org: string, text: string) => ({
    id: randomUUID(), organization_id: org, platform: 'linkedin', action_type: 'dm',
    target_id: 'https://www.linkedin.com/messaging/thread/2-UkVBTFNDSEVNQTEyMw/', suggested_text: text,
    metadata: { recipient_profile_url: 'https://www.linkedin.com/in/real-schema-person' },
  });
  const insertAction = (org: string, id: string, status: string) => db.query(
    `INSERT INTO public.community_ai_actions (id, tenant_id, organization_id, platform, action_type, target_id, suggested_text, status, execution_mode)
     VALUES ($1, $2, $2, 'linkedin', 'dm', 'https://www.linkedin.com/messaging/thread/2-UkVBTFNDSEVNQTEyMw/', 'x', $3, 'browser')
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`, [id, org, status]);

  it('8 concurrent equivalent DMs (own sessions, real queries) -> one allowed; once confirmed the next is DUPLICATE_MESSAGE', async () => {
    const org = newOrg();
    const cs = await sessions(8);
    try {
      const actions = cs.map(() => dm(org, 'Sending those details across now.'));
      for (const a of actions) await insertAction(org, a.id, 'pending');
      const out = await Promise.all(cs.map(async (c, i) => {
        const deps = { enforced: () => true, table: (t: string) => pgTable(c, t), rpc: (fn: string, a: any) => pgRpc(c, fn, a) };
        bind(c); // resolveEngagementPersons reads through ownedDbTable
        return checkOutreachSafeguard({ action: actions[i], source: 'manual', executionMode: 'browser' }, deps);
      }));
      const allowed = out.map((d, i) => (d.allowed ? actions[i].id : null)).filter(Boolean) as string[];
      expect(allowed).toHaveLength(1);
      expect(out.filter((d) => !d.allowed).every((d) => d.code === 'RECIPIENT_SEND_IN_FLIGHT')).toBe(true);

      await insertAction(org, allowed[0], 'executed');
      for (const a of actions) if (a.id !== allowed[0]) await insertAction(org, a.id, 'skipped');
      const c0 = cs[0]; bind(c0);
      const later = dm(org, '  sending those details ACROSS now. ');
      const d = await checkOutreachSafeguard({ action: later, source: 'manual', executionMode: 'browser' },
        { enforced: () => true, table: (t: string) => pgTable(c0, t), rpc: (fn: string, a: any) => pgRpc(c0, fn, a) });
      expect(d).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE', priorActionId: allowed[0] });
      // CONTROL: a distinct human message is allowed (the confirmed send prohibits only the duplicate)
      const other = dm(org, 'Here is the deck link.');
      await insertAction(org, other.id, 'pending');
      expect(await checkOutreachSafeguard({ action: other, source: 'manual', executionMode: 'browser' },
        { enforced: () => true, table: (t: string) => pgTable(c0, t), rpc: (fn: string, a: any) => pgRpc(c0, fn, a) }))
        .toMatchObject({ allowed: true, code: 'ALLOWED' });
    } finally { await end(cs); }
  });
});

describe('grants', () => {
  const fnSig = 'public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)';
  it('anon / authenticated: no execute, no read; service_role: execute + read, no direct ledger write', async () => {
    const { rows } = await db.query(`SELECT r.rolname,
        has_function_privilege(r.rolname, '${fnSig}', 'EXECUTE') AS exec,
        has_table_privilege(r.rolname, 'public.outreach_recipient_sends', 'SELECT') AS sel,
        has_table_privilege(r.rolname, 'public.outreach_recipient_sends', 'INSERT') AS ins,
        has_table_privilege(r.rolname, 'public.outreach_recipient_policies', 'SELECT') AS psel,
        has_table_privilege(r.rolname, 'public.outreach_recipient_policies', 'DELETE') AS pdel
      FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated', 'service_role') ORDER BY r.rolname`);
    const by = Object.fromEntries(rows.map((r) => [r.rolname, r]));
    for (const r of ['anon', 'authenticated']) {
      expect(by[r]).toMatchObject({ exec: false, sel: false, ins: false, psel: false, pdel: false });
    }
    expect(by.service_role).toMatchObject({ exec: true, sel: true, ins: false, psel: true, pdel: false });
  });
});

describe('review F110-1: every key element is validated on its own', () => {
  const insertKeys = (org: string, keys: (string | null)[]) => db.query(
    `INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code)
     VALUES ($1, 'linkedin', gen_random_uuid(), $2::text[], $3, 'manual', 'allowed', 'ALLOWED')`, [org, keys, HASH]);
  const e = () => hex(`e-${randomUUID()}`);

  it('a NULL element is refused by the function (22023) and by the CHECK (23514)', async () => {
    const org = newOrg();
    await expect(commit(db, { org, keys: [e(), null as unknown as string] })).rejects.toMatchObject({ code: '22023' });
    await expect(insertKeys(org, [e(), null])).rejects.toMatchObject({ code: '23514' });
  });

  it('one element holding "<key>,<key>" is refused by the function and by the CHECK', async () => {
    const org = newOrg();
    const glued = `${e()},${e()}`;
    await expect(commit(db, { org, keys: [glued] })).rejects.toMatchObject({ code: '22023' });
    await expect(insertKeys(org, [glued])).rejects.toMatchObject({ code: '23514' });
  });

  it('CONTROL: two separate well-formed elements are accepted by both', async () => {
    const org = newOrg();
    expect((await commit(db, { org, keys: [e(), e()] })).outcome).toBe('reserved');
    await expect(insertKeys(org, [e(), e()])).resolves.toBeDefined();
  });
});

describe('review F110-3: column-level privileges on the policy table', () => {
  it('service_role holds SELECT / INSERT / UPDATE on every policy column and REFERENCES on none', async () => {
    const { rows } = await db.query(`SELECT c.column_name,
        has_column_privilege('service_role', 'public.outreach_recipient_policies', c.column_name, 'SELECT') AS s,
        has_column_privilege('service_role', 'public.outreach_recipient_policies', c.column_name, 'INSERT') AS i,
        has_column_privilege('service_role', 'public.outreach_recipient_policies', c.column_name, 'UPDATE') AS u,
        has_column_privilege('service_role', 'public.outreach_recipient_policies', c.column_name, 'REFERENCES') AS r
      FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = 'outreach_recipient_policies'`);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.s && r.i && r.u && !r.r)).toBe(true);
  });
});

describe('review R-6: the key bound is 64 in the function and the CHECK', () => {
  const keysN = (n: number) => Array.from({ length: n }, () => hex(`n-${randomUUID()}`));
  it('64 keys reserve; 65 are refused by the function (22023) and by the CHECK (23514)', async () => {
    const org = newOrg();
    expect((await commit(db, { org, keys: keysN(64) })).outcome).toBe('reserved');
    await expect(commit(db, { org, keys: keysN(65) })).rejects.toMatchObject({ code: '22023' });
    await expect(db.query(
      `INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code)
       VALUES ($1, 'linkedin', gen_random_uuid(), $2::text[], $3, 'manual', 'allowed', 'ALLOWED')`, [org, keysN(65), HASH],
    )).rejects.toMatchObject({ code: '23514' });
  });
});

// Runs LAST: the rollback body executes inside a transaction that is always rolled back (BEGIN/COMMIT stripped).
describe('review F110-2: the rollback refuses while any reservation is younger than the longest window', () => {
  const body = readFileSync(join(__dirname, '../../../supabase/migrations/rollbacks/outreach_recipient_safeguard_rollback.sql'), 'utf8')
    .replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
  async function tryRollback(ageDays: number | null): Promise<Error | null> {
    await db.query('BEGIN');
    try {
      await db.query('DELETE FROM public.outreach_recipient_sends'); // only this transaction's view; rolled back below
      if (ageDays != null) {
        await db.query(
          `INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code, created_at)
           VALUES ($1, 'linkedin', gen_random_uuid(), ARRAY[$2], $3, 'manual', 'allowed', 'ALLOWED', now() - make_interval(days => $4))`,
          [newOrg(), hex(`rb-${randomUUID()}`), HASH, ageDays]);
      }
      await db.query(body);
      return null;
    } catch (err) {
      return err as Error;
    } finally {
      await db.query('ROLLBACK');
    }
  }

  it('a live reservation 60 days old blocks the rollback (31-90 day band)', async () => {
    const err = await tryRollback(60);
    expect(err?.message).toMatch(/ORS rollback refused: 1 live reservation/);
  });

  it('a live reservation 89 days old still blocks it', async () => {
    expect((await tryRollback(89))?.message).toMatch(/ORS rollback refused/);
  });

  it('CONTROL: a reservation older than every window (95 days) does not block it (and nothing persisted: rolled back)', async () => {
    expect(await tryRollback(95)).toBeNull();
    const { rows } = await db.query(`SELECT to_regclass('public.outreach_recipient_sends') AS t`);
    expect(rows[0].t).not.toBeNull();
  });
});

export {};
