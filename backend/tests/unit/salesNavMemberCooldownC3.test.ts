/**
 * C3 (SALESNAV-PLAYWRIGHT-READINESS 5 "Member-wide cool-down"): after a site rate limit or a checkpoint, NO new
 * reading starts for that LinkedIn member until the cool-down ends - refused at the Control Plane submission (before
 * a run exists) and released at the worker dispatch (under the lease, before any reservation or browser launch).
 * Every refusal has a CONTROL that differs only in time (after the window) or in the signal.
 */
import {
  cooldownEndOf, memberCooldown, memberCooldownFrom, CHECKPOINT_COOLDOWN_MS, MAX_STATED_COOLDOWN_MS,
  RATE_LIMIT_UNSTATED_COOLDOWN_MS,
} from '../../services/salesNav/memberCooldown';
import { createSalesNavDispatcher, type DispatchCandidate } from '../../services/workerDispatch/salesNavDispatchLoop';

const M = 'ACoAAAcooldownMember1';
const T = Date.parse('2026-12-07T10:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const rateRow = (atMs: number, retryAfterMs: number | null) =>
  ({ status: 'rate_limited', status_code: 'site_rate_limit', last_activity_at: iso(atMs), retry_after_at: retryAfterMs === null ? null : iso(retryAfterMs) });
const checkpointRow = (atMs: number) => ({ status: 'auth_expired', status_code: 'checkpoint', last_activity_at: iso(atMs), retry_after_at: null });

describe('C3: the cool-down rule (pure)', () => {
  it('rate limit with a STATED Retry-After cools until exactly then; control: one ms later it does not', () => {
    const rows = [rateRow(T, T + 3_600_000)];
    expect(memberCooldownFrom(rows, T + 3_599_999)).toEqual({ cooling: true, until: iso(T + 3_600_000), cause: 'site_rate_limit' });
    expect(memberCooldownFrom(rows, T + 3_600_000)).toEqual({ cooling: false });
  });
  it('rate limit WITHOUT a stated time cools for the unstated window; control: after it, not cooling', () => {
    const rows = [rateRow(T, null)];
    expect(memberCooldownFrom(rows, T + RATE_LIMIT_UNSTATED_COOLDOWN_MS - 1)).toMatchObject({ cooling: true, cause: 'site_rate_limit' });
    expect(memberCooldownFrom(rows, T + RATE_LIMIT_UNSTATED_COOLDOWN_MS)).toEqual({ cooling: false });
  });
  it('a stated time is clamped to 7 days, never ignored', () => {
    expect(cooldownEndOf(rateRow(T, T + 30 * 86_400_000))).toEqual({ endMs: T + MAX_STATED_COOLDOWN_MS, cause: 'site_rate_limit' });
  });
  it('checkpoint cools for the checkpoint window; control: after it, not cooling', () => {
    expect(memberCooldownFrom([checkpointRow(T)], T + CHECKPOINT_COOLDOWN_MS - 1)).toMatchObject({ cooling: true, cause: 'checkpoint' });
    expect(memberCooldownFrom([checkpointRow(T)], T + CHECKPOINT_COOLDOWN_MS)).toEqual({ cooling: false });
  });
  it('CONTROL: other stops carry no signal (logged_out, a refused close, a resumed run with no code)', () => {
    expect(memberCooldownFrom([
      { status: 'auth_expired', status_code: 'logged_out', last_activity_at: iso(T) },
      { status: 'refused', status_code: 'member_mismatch', last_activity_at: iso(T) },
      { status: 'running', status_code: null, last_activity_at: iso(T) },
    ], T + 1)).toEqual({ cooling: false });
  });
  it('the LATEST end wins across runs', () => {
    expect(memberCooldownFrom([rateRow(T, T + 60_000), checkpointRow(T)], T + 120_000)).toMatchObject({ cooling: true, cause: 'checkpoint', until: iso(T + CHECKPOINT_COOLDOWN_MS) });
  });
});

describe('C3: memberCooldown reads the run registry member-wide and fails closed', () => {
  const tableWith = (result: { data?: unknown; error?: unknown } | 'throw', seen: Array<[string, unknown]> = []) => () => {
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'gte', 'order']) q[m] = (...a: unknown[]) => { seen.push([m, a[0] === 'member_id' ? a[1] : a[0]]); return q; };
    q.limit = async () => { if (result === 'throw') throw new Error('x'); return result; };
    return q;
  };
  it('by member only (every company, every transport); cooling from a stored rate limit', async () => {
    const seen: Array<[string, unknown]> = [];
    const r = await memberCooldown(M, { table: tableWith({ data: [rateRow(T, T + 60_000)], error: null }, seen), now: () => new Date(T + 1) });
    expect(r).toMatchObject({ cooling: true, cause: 'site_rate_limit' });
    expect(seen).toContainEqual(['eq', M]);
    expect(seen.some(([m, v]) => m === 'eq' && v === 'organization_id')).toBe(false);
  });
  it('a read error, a throw or a bad member is unreadable - never "not cooling"', async () => {
    expect(await memberCooldown(M, { table: tableWith({ data: null, error: { message: 'x' } }) })).toBe('unreadable');
    expect(await memberCooldown(M, { table: tableWith('throw') })).toBe('unreadable');
    expect(await memberCooldown('not a member', { table: tableWith({ data: [], error: null }) })).toBe('unreadable');
    expect(await memberCooldown(M, { table: tableWith({ data: [], error: null }) })).toEqual({ cooling: false });   // control
  });
});

describe('C3: the worker dispatch releases a cooling member BEFORE any session, launch or reservation', () => {
  const cand: DispatchCandidate = {
    id: 'run-1', organization_id: 'org-1', member_id: M, initiated_by: 'user-1', url_kind: 'lead_list',
    engine_selected_at: iso(T), lease_owner: null, lease_expires_at: null,
  };
  function harness(cool: Awaited<ReturnType<typeof memberCooldown>>) {
    const sessions = { forMember: jest.fn(async () => ({ eligible: true as const, sessionRef: 'x' })) };
    const open = jest.fn(async () => ({ ok: false as const, code: 'launch_failed' as const }));
    let prep: unknown = null;
    const drive = jest.fn(async (_ctx: unknown, _id: unknown, input: any) => {
      prep = await input.afterClaim({ lease: { generation: 1 } });
      return { stoppedBy: 'test', pagesSubmitted: 0, released: true };
    });
    const d = createSalesNavDispatcher({
      identity: { owner: 'w', workerId: 'w', bootId: 'b' } as never,
      governance: async () => ({ allowed: true }) as never,
      entitlement: async () => ({ decision: 'allowed' }) as never,
      sessions: sessions as never,
      readerSession: { ready: async () => true, open } as never,
      memberCooldown: async () => cool,
      table: ((name: string) => {
        const q: any = { select: () => q, eq: () => q, order: () => q };
        q.limit = async () => ({ data: name === 'salesnav_extraction_runs'
          ? [{ ...cand, status: 'running', active_route: 'rpa', engine_selection_reason: 'playwright_eligible' }] : [], error: null });
        return q;
      }) as never,
      drive: drive as never,
      report: () => undefined,
      now: () => new Date(T),
    });
    return { d, sessions, open, prep: () => prep };
  }
  it('cooling -> release member_cooldown; no session read, no reader opened', async () => {
    const h = harness({ cooling: true, until: iso(T + 60_000), cause: 'site_rate_limit' });
    await h.d.tick(); await h.d.idle();
    expect(h.prep()).toEqual({ kind: 'release', reason: 'member_cooldown:site_rate_limit' });
    expect(h.sessions.forMember).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });
  it('unreadable -> a transient release (never proceeds)', async () => {
    const h = harness('unreadable');
    await h.d.tick(); await h.d.idle();
    expect(h.prep()).toEqual({ kind: 'release', reason: 'member_cooldown_unreadable' });
    expect(h.sessions.forMember).not.toHaveBeenCalled();
  });
  it('CONTROL: not cooling -> the session check runs', async () => {
    const h = harness({ cooling: false });
    await h.d.tick(); await h.d.idle();
    expect(h.sessions.forMember).toHaveBeenCalledTimes(1);
  });
});

describe('G-FLOW E2: the cool-down read is narrow and bounded (it runs on every submit, resume and dispatch claim)', () => {
  it('a SLOW read fails closed (unreadable) within the bound; CONTROL: a fast read answers', async () => {
    const hang = () => { const q: any = {}; for (const m of ['select', 'eq', 'in', 'gte', 'order', 'is']) q[m] = () => q; q.limit = () => new Promise(() => undefined); return q; };
    const t0 = Date.now();
    expect(await memberCooldown(M, { table: hang, timeoutMs: 40, organizationId: 'org-x' })).toBe('unreadable');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
  it('signals: only the needed column; company_id, action and resource_id in SQL; 24 h for ordinary signals, 7 d only for long stated ones', async () => {
    const calls: Array<{ table: string; ops: Array<[string, unknown, unknown]> }> = [];
    const table = (name: string) => {
      const rec = { table: name, ops: [] as Array<[string, unknown, unknown]> };
      calls.push(rec);
      const q: any = {};
      for (const m of ['select', 'eq', 'in', 'gte', 'order', 'is']) q[m] = (a: unknown, b: unknown) => { rec.ops.push([m, a, b]); return q; };
      q.limit = async () => ({ data: name === 'companies' ? [{ id: 'org-x' }] : [], error: null });
      return q;
    };
    expect(await memberCooldown(M, { table, now: () => new Date(T), organizationId: 'org-x' })).toEqual({ cooling: false });
    const signalReads = calls.filter((c) => c.table === 'audit_events');
    expect(signalReads).toHaveLength(2);
    for (const r of signalReads) {
      expect(r.ops).toContainEqual(['select', 'metadata', undefined]);
      expect(r.ops).toContainEqual(['eq', 'company_id', 'org-x']);
      expect(r.ops).toContainEqual(['eq', 'resource_id', M]);
    }
    const since = (r: typeof signalReads[0]) => r.ops.find((o) => o[0] === 'gte')![2];
    const byAction = (a: string) => signalReads.find((r) => r.ops.some((o) => o[0] === 'eq' && o[1] === 'action' && o[2] === a))!;
    expect(since(byAction('salesnav_member.cooldown'))).toBe(iso(T - 24 * 3_600_000));
    expect(since(byAction('salesnav_member.cooldown_long'))).toBe(iso(T - 7 * 24 * 3_600_000));
  });
});

describe('G-SEC S2 (review of fe68a5f8b): a FAILED companies read never becomes a null company key', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const C = require('../../services/salesNav/memberCooldown');
  /** companies: errors (or answers `companies`); audit_events: holds `signals`, records inserts */
  function db(opts: { companiesFail?: boolean; companies?: unknown[]; signals?: unknown[] } = {}) {
    const inserted: any[] = [];
    const table = (name: string) => {
      const filters: Array<[string, string, unknown]> = [];
      const q: any = {};
      for (const m of ['select', 'gte', 'order', 'in']) q[m] = () => q;
      q.eq = (c: string, v: unknown) => { filters.push(['eq', c, v]); return q; };
      q.is = (c: string, v: unknown) => { filters.push(['is', c, v]); return q; };
      q.insert = async (row: unknown) => { inserted.push(row); return { error: null }; };
      q.limit = async () => {
        if (name === 'companies') return opts.companiesFail ? { data: null, error: { message: 'down' } } : { data: opts.companies ?? [{ id: 'org-x' }], error: null };
        if (name === 'audit_events') {
          const act = filters.find((f) => f[1] === 'action')?.[2];
          return { data: (opts.signals ?? []).filter((s: any) => s.action === act).map((s: any) => ({ metadata: s.metadata })), error: null };
        }
        return { data: [], error: null };
      };
      return q;
    };
    return { table, inserted };
  }
  it('resolveAuditCompany: error -> unreadable; no row -> null (a non-companies org); a row -> the org', async () => {
    expect(await C.resolveAuditCompany('org-x', db({ companiesFail: true }).table)).toBe('unreadable');
    expect(await C.resolveAuditCompany('org-x', db({ companies: [] }).table)).toBeNull();
    expect(await C.resolveAuditCompany('org-x', db().table)).toBe('org-x');
  });
  it('the signal WRITE refuses on a companies read error (nothing keyed null); CONTROL: readable -> written under the org', async () => {
    const bad = db({ companiesFail: true });
    expect(await C.recordMemberCooldownSignal({ organizationId: 'org-x', memberId: M, cause: 'checkpoint' }, { table: bad.table })).toBe(false);
    expect(bad.inserted).toEqual([]);
    const ok = db();
    expect(await C.recordMemberCooldownSignal({ organizationId: 'org-x', memberId: M, cause: 'checkpoint' }, { table: ok.table })).toBe(true);
    expect(ok.inserted).toEqual([expect.objectContaining({ company_id: 'org-x' })]);
  });
  it('the signal READ (memberCooldown / readCooldownSignals) is unreadable on a companies read error - never "not cooling"', async () => {
    const until = iso(T + 3_600_000);
    const signals = [{ action: 'salesnav_member.cooldown', metadata: { cause: 'checkpoint', until, organization_id: 'org-x' } }];
    expect(await C.readCooldownSignals('org-x', M, { table: db({ companiesFail: true, signals }).table })).toBe('unreadable');
    const runs = () => { const q: any = {}; for (const m of ['select', 'eq', 'in', 'gte', 'order', 'is']) q[m] = () => q; q.limit = async () => ({ data: [], error: null }); return q; };
    const failing = db({ companiesFail: true, signals }).table;
    expect(await memberCooldown(M, { table: (n: string) => (n === 'salesnav_extraction_runs' ? runs() : failing(n)), now: () => new Date(T), organizationId: 'org-x' })).toBe('unreadable');
    const fine = db({ signals }).table;
    expect(await memberCooldown(M, { table: (n: string) => (n === 'salesnav_extraction_runs' ? runs() : fine(n)), now: () => new Date(T), organizationId: 'org-x' }))
      .toEqual({ cooling: true, until, cause: 'checkpoint' });                                 // control
  });
  it('G-FLOW: a LONG stated cool-down is written as salesnav_member.cooldown_long and read on its own (no run row at all)', async () => {
    const w = db();
    const at = T;
    expect(await C.recordMemberCooldownSignal({ organizationId: 'org-x', memberId: M, cause: 'site_rate_limit', retryAfterAt: iso(at + 3 * 24 * 3_600_000) },
      { table: w.table, now: () => new Date(at) })).toBe(true);
    expect(w.inserted).toEqual([expect.objectContaining({ action: 'salesnav_member.cooldown_long', metadata: expect.objectContaining({ until: iso(at + 3 * 24 * 3_600_000) }) })]);
    const signals = w.inserted.map((r: any) => ({ action: r.action, metadata: r.metadata }));
    const runs = () => { const q: any = {}; for (const m of ['select', 'eq', 'in', 'gte', 'order', 'is']) q[m] = () => q; q.limit = async () => ({ data: [], error: null }); return q; };
    const read = db({ signals }).table;
    expect(await memberCooldown(M, { table: (n: string) => (n === 'salesnav_extraction_runs' ? runs() : read(n)), now: () => new Date(at + 2 * 24 * 3_600_000), organizationId: 'org-x' }))
      .toEqual({ cooling: true, until: iso(at + 3 * 24 * 3_600_000), cause: 'site_rate_limit' });
    // CONTROL: a 2 h stated wait is an ordinary signal
    const s2 = db();
    await C.recordMemberCooldownSignal({ organizationId: 'org-x', memberId: M, cause: 'site_rate_limit', retryAfterAt: iso(at + 2 * 3_600_000) }, { table: s2.table, now: () => new Date(at) });
    expect(s2.inserted[0].action).toBe('salesnav_member.cooldown');
  });
});
