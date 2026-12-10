/**
 * Agent G (independent QA, 2026-11-29) - heartbeat flooding (criterion 14) and stale heartbeat data (criterion 15).
 * Filter-applying row doubles (controlTowerDoubles.rowsTable): a query that forgets a filter returns the wrong rows.
 * The concurrent multi-connection storm runs on the real schema (qaG_runtime_control_tower.test.ts).
 */
import { HEARTBEAT_COALESCE_SECONDS, HEARTBEAT_ORG_INSERTS_PER_HOUR, recordExtensionHeartbeat, type HeartbeatMemo } from '../../services/extensionHeartbeat';
import { eligibilityFor } from '../../services/sessionAvailability/sessionAvailability';
import { HEARTBEAT_ROWS_CAP } from '../../services/sessionAvailability/heartbeatRows';
import { isAvailableWorkerRow, workerHealthRuntimeAvailability } from '../../services/workerDispatch/workerRuntimeAvailability';
import { rowsTable } from '../helpers/controlTowerDoubles';

const ORG = 'org-qag-hb';
const ORG2 = 'org-qag-hb-2';
const USER = 'user-qag-hb';
const M1 = 'ACoAAAqaGhb000000001';
const T0 = new Date('2026-11-29T12:00:00Z');
const fresh = (): HeartbeatMemo => ({ writes: new Map(), orgInserts: new Map() });
const sess = (over: Record<string, unknown> = {}) => ({ userId: USER, orgId: ORG, product: 'salesnav', expiresAt: T0.getTime() + 12 * 3600_000, ...over });
const writes = (calls: Array<{ op: string; payload?: any; filters: string[] }>) => calls.filter((c) => c.op === 'update' || c.op === 'insert');

// =====================================================================================================================
describe('14. heartbeat flooding is throttled', () => {
  it('10,000 signed calls of ONE session over 10 minutes (one instance) -> at most one row write per 30 s window', async () => {
    const t = rowsTable([]);
    const memo = fresh();
    const outs: Record<string, number> = {};
    for (let i = 0; i < 10_000; i++) {
      const now = new Date(T0.getTime() + i * 60);              // every 60 ms
      const o = await recordExtensionHeartbeat(sess(), { table: t.table, now: () => now, memo });
      outs[o] = (outs[o] ?? 0) + 1;
    }
    const windows = Math.ceil((10_000 * 60) / (HEARTBEAT_COALESCE_SECONDS * 1000)) + 1;
    expect(t.rows).toHaveLength(1);
    expect((outs.inserted ?? 0) + (outs.updated ?? 0)).toBeLessThanOrEqual(windows);
    // layer 1 (memory) absorbed nearly everything: DB round-trips are bounded too, not just writes
    expect(t.calls.length).toBeLessThanOrEqual(windows * 3);
    expect(outs.failed ?? 0).toBe(0);
  });
  it('the same flood from COLD instances (no shared memory): the conditional UPDATE alone still writes at most once per window', async () => {
    const t = rowsTable([]);
    let rowWrites = 0;
    let lastSeen: unknown = null;
    for (let i = 0; i < 2_000; i++) {
      const now = new Date(T0.getTime() + i * 300);             // 10 minutes
      await recordExtensionHeartbeat(sess(), { table: t.table, now: () => now, memo: fresh() });
      if (t.rows[0]?.last_seen !== lastSeen) { rowWrites += 1; lastSeen = t.rows[0]?.last_seen; }
    }
    expect(t.rows).toHaveLength(1);
    expect(rowWrites).toBeLessThanOrEqual(Math.ceil(600 / HEARTBEAT_COALESCE_SECONDS) + 1);
  });
  it('CONTROL: calls 31 s apart are each written (the throttle is the window, not a silent drop of the session)', async () => {
    const t = rowsTable([]);
    const memo = fresh();
    const outs: string[] = [];
    for (let i = 0; i < 5; i++) { const now = new Date(T0.getTime() + i * 31_000); outs.push(await recordExtensionHeartbeat(sess(), { table: t.table, now: () => now, memo })); }
    expect(outs).toEqual(['inserted', 'updated', 'updated', 'updated', 'updated']);
  });
  it('a flood of NEW sessions of one company is capped per hour; another company is unaffected', async () => {
    const t = rowsTable([]);
    const memo = fresh();
    for (let i = 0; i < HEARTBEAT_ORG_INSERTS_PER_HOUR + 50; i++) await recordExtensionHeartbeat(sess({ userId: `flood-${i}` }), { table: t.table, now: () => T0, memo });
    expect(t.rows.filter((r) => r.org_id === ORG)).toHaveLength(HEARTBEAT_ORG_INSERTS_PER_HOUR);
    expect(await recordExtensionHeartbeat(sess({ userId: 'other-user', orgId: ORG2 }), { table: t.table, now: () => T0, memo })).toBe('inserted');
    // the cap window resets after an hour
    expect(await recordExtensionHeartbeat(sess({ userId: 'late' }), { table: t.table, now: () => new Date(T0.getTime() + 3_601_000), memo })).toBe('inserted');
  });
  it('a flood can never change the product or the tenant: the product comes from the token only; writes are scoped by (user, org, product)', async () => {
    const t = rowsTable([{ id: 'x', user_id: USER, org_id: ORG2, product: 'salesnav', last_seen: '2026-11-29T00:00:00', expires_at: '2026-11-30T00:00:00' }]);
    for (const product of ['SALESNAV', 'salesnav ', { toString: () => 'salesnav' }, 'linkedin_engagement']) {
      await recordExtensionHeartbeat(sess({ product }), { table: t.table, now: () => T0, memo: fresh() });
    }
    const mine = t.rows.filter((r) => r.org_id === ORG);
    expect(mine.map((r) => String(r.product ?? null)).sort()).toEqual(['linkedin_engagement', 'null']);
    expect(t.rows.find((r) => r.org_id === ORG2)!.last_seen).toBe('2026-11-29T00:00:00');      // the other tenant untouched
    // every write carried the session's own (user, org) filter or was an insert of the session's own row
    for (const c of writes(t.calls)) { if (c.op === 'update') expect(c.filters).toEqual(expect.arrayContaining(['eq:user_id', 'eq:org_id'])); else expect(c.payload).toMatchObject({ user_id: USER, org_id: ORG }); }
  });
  it('a throwing store never throws out of the heartbeat (the HTTP response never depends on it)', async () => {
    const boom = () => { throw new Error('down'); };
    expect(await recordExtensionHeartbeat(sess(), { table: boom as never, now: () => T0, memo: fresh() })).toBe('failed');
  });
});

// =====================================================================================================================
describe('15. stale heartbeat data cannot establish eligibility', () => {
  const zoneless = (d: Date) => d.toISOString().replace('Z', '');
  const row = (o: { ageS?: number; lastSeen?: string | null; expInS?: number | null; product?: string | null; user?: string; org?: string }) => ({
    user_id: o.user ?? USER, org_id: o.org ?? ORG, product: o.product === undefined ? 'salesnav' : o.product,
    last_seen: o.lastSeen !== undefined ? o.lastSeen : zoneless(new Date(T0.getTime() - (o.ageS ?? 5) * 1000)),
    expires_at: o.expInS === null ? null : zoneless(new Date(T0.getTime() + (o.expInS ?? 86_400) * 1000)),
  });
  const binding = (member: string | 'unreadable' = M1) => ({ path: 'salesnav_member_bindings', memberFor: async () => member, boundInCompany: async () => true, bind: async () => ({}) }) as never;
  const ask = (rows: any[], mode: 'interactive' | 'unattended', over: Record<string, unknown> = {}) => {
    const t = rowsTable(rows);
    return eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode }, {
      table: t.table, now: () => T0, binding: binding(), membership: async () => ({ ok: true }) as never,
      providerAuth: async () => ({ state: 'unknown', observedAt: null, source: null }), ...over,
    });
  };

  it('CONTROL: a 5 s old salesnav heartbeat of the bound member is eligible in both modes', async () => {
    expect(await ask([row({})], 'unattended')).toMatchObject({ eligible: true });
    expect(await ask([row({})], 'interactive')).toMatchObject({ eligible: true });
  });
  it.each([
    ['121 s old (unattended window 120 s)', [row({ ageS: 121 })], 'unattended', 'not_fresh_for_mode'],
    ['601 s old (interactive window 600 s)', [row({ ageS: 601 })], 'interactive', 'no_live_session'],
    ['10 s in the FUTURE (beyond 5 s skew)', [row({ ageS: -10 })], 'interactive', 'not_fresh_for_mode'],
    ['last_seen unparseable', [row({ lastSeen: 'yesterday' })], 'interactive', 'not_fresh_for_mode'],
    ['last_seen null', [row({ lastSeen: null })], 'interactive', 'no_live_session'],
    ['token expires in 10 min (unattended)', [row({ expInS: 600 })], 'unattended', 'token_expiring'],
    ['token expiry unknown (unattended)', [row({ expInS: null })], 'unattended', 'token_expiry_unknown'],
    ['legacy package (product null)', [row({ product: null })], 'interactive', 'product_not_salesnav'],
    ['the other tenant\'s fresh row only', [row({ org: ORG2 })], 'interactive', 'no_live_session'],
  ])('%s -> NOT eligible (%s / %s)', async (_n, rows, mode, reason) => {
    expect(await ask(rows as any[], mode as never)).toMatchObject({ eligible: false, reason });
  });
  it('a fresh heartbeat whose user was REMOVED from the company after it was written is not eligible (membership re-read now)', async () => {
    expect(await ask([row({})], 'unattended', { membership: async () => ({ ok: false, outcome: 'denied' }) })).toMatchObject({ eligible: false, reason: 'membership_revoked' });
    expect(await ask([row({})], 'unattended', { membership: async () => { throw new Error('down'); } })).toMatchObject({ eligible: false, reason: 'membership_unknown' });
  });
  it('a fresh heartbeat of a user bound to ANOTHER member is not eligible; an unreadable binding is not either', async () => {
    expect(await ask([row({})], 'interactive', { binding: binding('ACoAAAqaGhbOTHER0001') })).toMatchObject({ eligible: false, reason: 'member_mismatch' });
    expect(await ask([row({})], 'interactive', { binding: binding('unreadable') })).toMatchObject({ eligible: false, reason: 'binding_unreadable' });
  });
  it('a page cut off at the cap (many stale rows first) is presence_unreadable, never "the member is not there"', async () => {
    const many = Array.from({ length: HEARTBEAT_ROWS_CAP + 1 }, (_, i) => row({ user: `u-${i}`, product: 'linkedin_engagement', ageS: 10 }));
    expect(await ask(many, 'interactive')).toMatchObject({ eligible: false, reason: 'presence_unreadable' });
  });
  it('an unreadable heartbeat store is presence_unreadable (never eligible, never "no session")', async () => {
    const t = rowsTable([row({})], { fail: true });
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'interactive' }, { table: t.table, now: () => T0, binding: binding() }))
      .toMatchObject({ eligible: false, reason: 'presence_unreadable' });
  });
  it('the mode is CLOSED: anything but exactly "interactive" gets the stricter unattended window', async () => {
    for (const mode of ['INTERACTIVE', 'interactive ', null, undefined, 1]) {
      expect(await ask([row({ ageS: 200 })], mode as never)).toMatchObject({ eligible: false, reason: 'not_fresh_for_mode' });
    }
    expect(await ask([row({ ageS: 200 })], 'interactive')).toMatchObject({ eligible: true });   // control
  });

  describe('the worker heartbeat (worker_health) is held to the same rule', () => {
    const meta = { schema: 1, draining: false, dispatch_enabled: true, capacity_free: 1 };
    const wrow = (ageS: number, over: Record<string, unknown> = {}) => ({ worker_type: 'salesnav_playwright', status: 'healthy', heartbeat_at: new Date(T0.getTime() - ageS * 1000).toISOString(), metadata: meta, ...over });
    it('CONTROL: a 20 s old healthy row is a live worker', async () => {
      const t = rowsTable([wrow(20)]);
      expect(await workerHealthRuntimeAvailability({ table: t.table, now: () => T0 }).available()).toBe(true);
    });
    it.each([
      ['91 s old', wrow(91)],
      ['draining', wrow(5, { metadata: { ...meta, draining: true } })],
      ['no free capacity', wrow(5, { metadata: { ...meta, capacity_free: 0 } })],
      ['degraded', wrow(5, { status: 'degraded' })],
      ['dispatch disabled', wrow(5, { metadata: { ...meta, dispatch_enabled: false } })],
      ['2 min in the future', wrow(-120)],
    ])('%s -> not available', async (_n, r) => {
      const t = rowsTable([r]);
      expect(await workerHealthRuntimeAvailability({ table: t.table, now: () => T0 }).available()).toBe(false);
    });
    it('QA m-1 FIXED: a worker heartbeat is held to the extension\'s 5 s clock-skew tolerance (CLOCK_SKEW_TOLERANCE_SECONDS)', () => {
      expect(isAvailableWorkerRow(wrow(-55) as never, T0.getTime())).toBe(false);
      expect(isAvailableWorkerRow(wrow(-6) as never, T0.getTime())).toBe(false);
      // CONTROL: within the tolerance it is fresh
      expect(isAvailableWorkerRow(wrow(-5) as never, T0.getTime())).toBe(true);
      expect(isAvailableWorkerRow(wrow(0) as never, T0.getTime())).toBe(true);
    });
  });
});
