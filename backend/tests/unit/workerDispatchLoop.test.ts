/**
 * WORKER-DISPATCH - the Sales Navigator Playwright worker consumer (backend/services/workerDispatch/salesNavDispatchLoop.ts).
 *   - the run row is the job: only running + rpa + playwright_eligible + no live lease rows are candidates (the fake
 *     store APPLIES the query filters; the rows it must exclude are present in it);
 *   - the claim is the run lease: two dispatchers never drive one run;
 *   - the order: governance -> claim -> entitlement -> session eligibility -> reader session; A-Q3 outcome mapping;
 *   - tenant + provider account come only from the claimed row;
 *   - per-org fairness and caps; stop / drain.
 * Each refusal has its control.
 */
import { createSalesNavDispatcher, pickCandidates, scanDispatchableRuns, UNAVAILABLE_PAUSE_AFTER, type DispatchCandidate, type DriveReport } from '../../services/workerDispatch/salesNavDispatchLoop';
import type { ReaderSessionPort, EntitlementPort } from '../../services/workerDispatch/salesNavDispatchPorts';
import { workerIdentity } from '../../services/workerDispatch/workerIdentity';
import type { EngineReadPage } from '../../services/salesNav/loop';
import { selectRunEngine } from '../../services/salesNav/runLease';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG_A = 'org-wd-a';
const ORG_B = 'org-wd-b';
const LIST = 'https://www.linkedin.com/sales/lists/people/7171';
const memberOf = (i: number) => `ACoAAAwdLoopMember0${String(i).padStart(3, '0')}`;
const urn = (m: string) => `urn:li:fsd_profile:${m}`;

const okPage: EngineReadPage = async (cmd) => ({
  finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: false, listTotal: 1,
  leads: [{ lead_key: `ACwAAAwdLoopLead00000000000${cmd.pageIndex}`, full_name: 'Lead' }], readerVersion: 'snr-1',
});

async function world() {
  const db = fakeDb();
  let now = new Date('2026-11-29T12:00:00Z');
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  // integration: B's execution governance now runs at /next and /pages too (route gate AND TPIG); the world opens
  // both, exactly as it opened the gate alone before the merge (TPIG itself is not under test here)
  const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
  const loopDeps = { store, gate: OPEN_GATE, governance: OPEN_GATE, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  let n = 0;
  /** A run created + assigned exactly as the Control Tower does: queued start, then select_engine. */
  const assigned = async (org: string, engine: 'rpa' | 'extension' = 'rpa') => {
    const m = memberOf(++n);
    const c = { organizationId: org, initiatedBy: `user-${org}-${n}` };
    await bindSalesNavMember(c, 'extension', m, { table: db.table });
    const r = await startSalesNavRun(c, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: clock });
    if (!('runId' in r)) throw new Error('no run');
    const sel = await selectRunEngine(c, r.runId, { engine, reason: engine === 'rpa' ? 'playwright_eligible' : 'extension_eligible', detail: null }, store);
    if (sel.outcome !== 'selected') throw new Error(sel.outcome);
    // the 073 column defaults the in-memory store leaves unset (the real row has them NULL)
    for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; }
    now = new Date(now.getTime() + 1000);
    return { runId: r.runId, member: m, ctx: c, row: () => db.t.salesnav_extraction_runs.find((x) => x.id === r.runId)! };
  };
  return { db, store, rpc, quota, ingest, loopDeps, assigned, clock, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
type W = Awaited<ReturnType<typeof world>>;

const allow: EntitlementPort = async () => ({ decision: 'allowed' });
const eligible = { forMember: async () => ({ eligible: true as const, sessionRef: 'rpa_sessions:linkedin:x' }) };
/** A reader session double that reports what it was opened for and attests the member it is opened for. */
function readerFor(opened: Array<{ organizationId: string; memberId: string }>, readPage: EngineReadPage = okPage): ReaderSessionPort & { closed: number } {
  const port = {
    closed: 0,
    ready: async () => true,
    open: async (i: { organizationId: string; memberId: string }) => {
      opened.push({ organizationId: i.organizationId, memberId: i.memberId });
      return { ok: true as const, session: { readPage, observedMemberId: urn(i.memberId), readerVersion: 'snr-1', close: async () => { port.closed += 1; } } };
    },
  };
  return port;
}

function dispatcher(w: W, over: Record<string, unknown> = {}) {
  const reports: DriveReport[] = [];
  const opened: Array<{ organizationId: string; memberId: string }> = [];
  const reader = readerFor(opened);
  const d = createSalesNavDispatcher({
    identity: workerIdentity({ workerId: 'worker-wd', bootNonce: 'bootwdloop1' })!,
    table: w.db.table, loopDeps: w.loopDeps, now: w.clock,
    governance: async () => ({ decision: 'open' }), entitlement: allow, sessions: eligible, readerSession: reader,
    paceMs: 0, readDeadlineMs: 5_000, report: (r) => reports.push(r), log: () => {},
    ...over,
  } as never);
  return { d, reports, opened, reader };
}

describe('the scan: the run row is the job', () => {
  it('only running + rpa + playwright_eligible rows without a live lease; CONTROL rows of every other shape are present and excluded', async () => {
    const w = await world();
    const target = await w.assigned(ORG_A);
    const ext = await w.assigned(ORG_A, 'extension');                  // the extension's run
    const leased = await w.assigned(ORG_B);
    Object.assign(leased.row(), { lease_owner: 'wkr:x.bootxxxxxx.aaaaaaaaaaaa', lease_expires_at: new Date(w.clock().getTime() + 60_000).toISOString() });
    const lapsed = await w.assigned(ORG_B);
    Object.assign(lapsed.row(), { lease_owner: 'wkr:x.bootxxxxxx.bbbbbbbbbbbb', lease_expires_at: new Date(w.clock().getTime() - 1).toISOString() });
    const paused = await w.assigned(ORG_A);
    paused.row().status = 'paused_engine_unavailable';
    const legacy = await w.assigned(ORG_A);
    legacy.row().engine_selection_reason = null;                      // not a Control Tower assignment
    const got = await scanDispatchableRuns(w.db.table, w.clock());
    expect(got === 'unreadable' ? got : got.map((c) => c.id).sort()).toEqual([target.runId, lapsed.runId].sort());
    expect(w.db.t.salesnav_extraction_runs.map((r) => r.id)).toEqual(expect.arrayContaining([ext.runId, leased.runId, paused.runId, legacy.runId]));
  });
  it('a failed read is unreadable, never "no work"; CONTROL: a readable empty table is []', async () => {
    const down = fakeDb({ failTable: 'salesnav_extraction_runs', failOp: 'select' });
    expect(await scanDispatchableRuns(down.table, new Date())).toBe('unreadable');
    expect(await scanDispatchableRuns(fakeDb().table, new Date())).toEqual([]);
    expect(await scanDispatchableRuns(() => { throw new Error('x'); }, new Date())).toBe('unreadable');
  });
});

describe('pickCandidates: per-org fairness', () => {
  const c = (id: string, org: string): DispatchCandidate => ({ id, organization_id: org, member_id: 'm', initiated_by: null, url_kind: 'lead_list', engine_selected_at: id, lease_owner: null, lease_expires_at: null });
  const base = { activeByOrg: new Map<string, number>(), activeRuns: new Set<string>(), skipRun: () => false, skipOrg: () => false };
  it('round-robin: org A\'s backlog cannot take every slot', () => {
    const list = [c('1', 'A'), c('2', 'A'), c('3', 'A'), c('4', 'B')];
    expect(pickCandidates(list, { ...base, free: 2, perOrg: 3 }).map((x) => x.id)).toEqual(['1', '4']);
    // CONTROL: with only org A present, A gets both slots
    expect(pickCandidates(list.slice(0, 3), { ...base, free: 2, perOrg: 3 }).map((x) => x.id)).toEqual(['1', '2']);
  });
  it('per-org cap counts the drives already active; skipped runs / orgs / active runs are never picked', () => {
    const list = [c('1', 'A'), c('2', 'B'), c('3', 'C')];
    expect(pickCandidates(list, { ...base, free: 3, perOrg: 1, activeByOrg: new Map([['A', 1]]), activeRuns: new Set(['3']), skipRun: (id) => id === '2', skipOrg: () => false })).toEqual([]);
    expect(pickCandidates(list, { ...base, free: 3, perOrg: 1 }).map((x) => x.id)).toEqual(['1', '2', '3']);
  });
});

describe('a drive end to end through the dispatcher', () => {
  it('claims, reads with the session opened for THE ROW\'s tenant + member, completes, closes the session', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const { d, reports, opened, reader } = dispatcher(w);
    expect(await d.tick()).toMatchObject({ candidates: 1, started: 1 });
    await d.idle();
    expect(a.row()).toMatchObject({ status: 'completed', pages_read: 1, lease_owner: null });
    expect(opened).toEqual([{ organizationId: ORG_A, memberId: a.member }]);
    expect(reader.closed).toBe(1);
    expect(reports).toEqual([expect.objectContaining({ runId: a.runId, organizationId: ORG_A, stoppedBy: 'stop:completed', pagesSubmitted: 1 })]);
    expect(reports[0].owner).toMatch(/^wkr:worker-wd\.bootwdloop1$/);
  });
  it('two dispatchers, one run: exactly one drives it (the lease claim decides)', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowReader = readerFor([], async (cmd) => { await gate; return okPage(cmd); });
    const one = dispatcher(w, { readerSession: slowReader });
    const two = dispatcher(w, { identity: workerIdentity({ workerId: 'worker-two', bootNonce: 'boottwo001' })!, readerSession: slowReader });
    await one.d.tick();
    await new Promise((r) => setImmediate(r));
    await two.d.tick();
    release();
    await Promise.all([one.d.idle(), two.d.idle()]);
    const all = [...one.reports, ...two.reports];
    expect(all.filter((r) => r.pagesSubmitted === 1)).toHaveLength(1);
    expect(a.row().pages_read).toBe(1);
  });
});

describe('A-Q3 outcome mapping', () => {
  it(`entitlement unavailable: released not attempted (dispatchable) x${UNAVAILABLE_PAUSE_AFTER - 1}, the ${UNAVAILABLE_PAUSE_AFTER}th pauses engine_offline`, async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const ent = jest.fn(async (_i: unknown) => ({ decision: 'unavailable' as const }));
    const { d, reports } = dispatcher(w, { entitlement: ent });
    for (let i = 1; i < UNAVAILABLE_PAUSE_AFTER; i += 1) {
      await d.tick(); await d.idle();
      expect(a.row()).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, pending_page_index: null });
      w.advance(16 * 60_000);                                            // past the backoff
    }
    await d.tick(); await d.idle();
    expect(a.row()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline', uncertain_page_index: null, closed_at: null });
    expect(w.quota).not.toHaveBeenCalled();
    expect(reports.map((r) => r.stoppedBy)).toEqual([...Array(UNAVAILABLE_PAUSE_AFTER - 1).fill('release:entitlement_unavailable'), 'pause:paused_engine_unavailable']);
    expect(ent).toHaveBeenCalledWith({ organizationId: ORG_A, resource: 'automation_executions', requestKey: `salesnav_run:${a.runId}`, units: 0 });
  });
  it('a run in backoff is not re-claimed on the next poll; CONTROL: after the backoff it is', async () => {
    const w = await world();
    await w.assigned(ORG_A);
    const ent = jest.fn(async (_i: unknown) => ({ decision: 'unavailable' as const }));
    const { d } = dispatcher(w, { entitlement: ent });
    await d.tick(); await d.idle();
    expect(await d.tick()).toMatchObject({ started: 0 });
    w.advance(61_000);
    expect(await d.tick()).toMatchObject({ started: 1 });
    await d.idle();
  });
  it('quota_exceeded: released, nothing reserved, NO status change (B defines one), backed off', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const { d, reports } = dispatcher(w, { entitlement: async () => ({ decision: 'quota_exceeded' }) });
    await d.tick(); await d.idle();
    expect(reports[0]).toMatchObject({ stoppedBy: 'release:entitlement_quota_exceeded', released: true });
    expect(a.row()).toMatchObject({ status: 'running', lease_owner: null });
    expect(w.quota).not.toHaveBeenCalled();
    expect(d.backoffOf(a.runId)).not.toBeNull();
  });
  it.each([['no_session'], ['session_invalid']] as const)('session eligibility %s -> auth_expired/logged_out (resumable)', async (reason) => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const { d, opened } = dispatcher(w, { sessions: { forMember: async () => ({ eligible: false, reason }) } });
    await d.tick(); await d.idle();
    expect(a.row()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', uncertain_page_index: null });
    expect(opened).toEqual([]);                                         // no browser for an ineligible session
  });
  it('P0-5: the session is asked for the run owner (initiated_by) - never member-only', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const seen: Array<Record<string, unknown>> = [];
    const { d } = dispatcher(w, { sessions: { forMember: async (input: Record<string, unknown>) => { seen.push(input); return { eligible: true as const, sessionRef: 'rpa_sessions:linkedin:x' }; } } });
    await d.tick(); await d.idle();
    expect(seen.length).toBeGreaterThan(0);
    const owner = (a.row() as { initiated_by?: string | null }).initiated_by;
    expect(typeof owner === 'string' && owner.length > 0).toBe(true);    // CONTROL: the fixture run has a user
    for (const input of seen) expect(input).toMatchObject({ organizationId: ORG_A, userId: owner });
  });
  it('P0-5 (review finding 2): the reader session is OPENED for the run owner too (binder re-checked on restore)', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const seen: Array<Record<string, unknown>> = [];
    const { d } = dispatcher(w, { readerSession: { ready: async () => true,
      open: async (i: Record<string, unknown>) => { seen.push(i); return { ok: false as const, code: 'no_session' as const }; } } });
    await d.tick(); await d.idle();
    const owner = (a.row() as { initiated_by?: string | null }).initiated_by;
    expect(typeof owner === 'string' && owner.length > 0).toBe(true);    // CONTROL: the fixture run has a user
    expect(seen.length).toBeGreaterThan(0);
    for (const input of seen) expect(input).toMatchObject({ organizationId: ORG_A, userId: owner });
    expect(a.row()).toMatchObject({ status: 'auth_expired' });           // another user's login is never used
  });
  it('session store unreadable is transient (release), never auth_expired', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const { d } = dispatcher(w, { sessions: { forMember: async () => ({ eligible: false, reason: 'unreadable' }) } });
    await d.tick(); await d.idle();
    expect(a.row()).toMatchObject({ status: 'running', lease_owner: null });
  });
  it.each([
    ['checkpoint', 'auth_expired', 'checkpoint'], ['login_wall', 'auth_expired', 'logged_out'],
    ['identity_mismatch', 'auth_expired', 'logged_out'], ['launch_failed', 'running', null], ['not_wired', 'running', null],
  ] as const)('reader session %s -> %s', async (code, status, statusCode) => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const { d } = dispatcher(w, { readerSession: { ready: async () => true, open: async () => ({ ok: false, code }) } });
    await d.tick(); await d.idle();
    expect(a.row()).toMatchObject({ status, status_code: statusCode, lease_owner: null });
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('governance closed: no claim, run untouched, backed off', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const gen = a.row().lease_generation;
    const { d, reports } = dispatcher(w, { governance: async () => ({ decision: 'closed', reason: 'gate_closed' }) });
    await d.tick(); await d.idle();
    expect(reports[0].stoppedBy).toBe('governance:closed');
    expect(a.row().lease_generation).toBe(gen);
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_claim');
  });
  it('DEFAULT ports (nothing wired) fail closed: no lease is ever taken', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    const gen = a.row().lease_generation;
    const d = createSalesNavDispatcher({ identity: workerIdentity({ workerId: 'w', bootNonce: 'bootdefault1' })!, table: w.db.table,
      sessions: eligible, loopDeps: w.loopDeps, now: w.clock, log: () => {}, report: () => {} });
    await d.tick(); await d.idle();
    expect(a.row()).toMatchObject({ status: 'running', lease_owner: null, lease_generation: gen });
  });
});

describe('tenancy, caps, stop / drain', () => {
  it('two tenants: each drive uses its own row\'s tenant + member; per-org cap 1 with capacity 2 drives one run of each', async () => {
    const w = await world();
    const a1 = await w.assigned(ORG_A);
    await w.assigned(ORG_A);
    const b1 = await w.assigned(ORG_B);
    const { d, opened } = dispatcher(w, { capacity: 2, perOrg: 1 });
    expect(await d.tick()).toMatchObject({ started: 2 });
    await d.idle();
    expect(opened).toEqual([{ organizationId: ORG_A, memberId: a1.member }, { organizationId: ORG_B, memberId: b1.member }]);
  });
  it('a BLOCKED org (and an unreadable brake) is skipped; CONTROL: READY org dispatched', async () => {
    const w = await world();
    await w.assigned(ORG_A);
    const b = await w.assigned(ORG_B);
    const { d, opened } = dispatcher(w, { capacity: 3, perOrg: 1, orgBlocked: async (org: string) => { if (org === ORG_A) return true; return false; } });
    await d.tick(); await d.idle();
    expect(opened).toEqual([{ organizationId: ORG_B, memberId: b.member }]);
    const w2 = await world();
    await w2.assigned(ORG_A);
    const x = dispatcher(w2, { orgBlocked: async () => { throw new Error('down'); } });
    expect(await x.d.tick()).toMatchObject({ started: 0 });
  });
  it('after stop() nothing is claimed; CONTROL: before stop it is', async () => {
    const w = await world();
    await w.assigned(ORG_A);
    const { d } = dispatcher(w);
    d.stop();
    expect(await d.tick()).toMatchObject({ skipped: 'stopped', started: 0 });
    const w2 = await world();
    await w2.assigned(ORG_A);
    const x = dispatcher(w2);
    expect(await x.d.tick()).toMatchObject({ started: 1 });
    await x.d.idle();
  });
  it('drain: an active multi-page drive yields at its next page boundary - released, run still dispatchable', async () => {
    const w = await world();
    const a = await w.assigned(ORG_A);
    let d!: ReturnType<typeof dispatcher>['d'];
    let sigterm!: () => void;
    const reading = new Promise<void>((r) => { sigterm = r; });
    const pages: EngineReadPage = async (cmd) => {
      if (cmd.pageIndex === 0) { d.stop(); sigterm(); }                // SIGTERM arrives while page 0 is read
      return { ...(await okPage(cmd) as object), hasNextPage: true, listTotal: 100 } as never;
    };
    const x = dispatcher(w, { readerSession: readerFor([], pages) });
    d = x.d;
    await d.tick();
    await reading;                                                      // the drive is mid-page when the drain starts
    expect(await d.drain(5_000)).toBe('drained');
    expect(x.reports[0]).toMatchObject({ stoppedBy: 'yield', pagesSubmitted: 1, released: true });
    expect(a.row()).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, next_page_index: 1, pending_page_index: null });
  });
});
