/**
 * Agent G (independent QA, 2026-11-29) - the durable worker, both engines, and their shared lease, adversarially.
 * Synthetic only: the shared fake 073 store (filters applied) + the 20270315000020 lease double + a synthetic reader.
 * The SQL itself (claim / release / reconcile / fence trigger) is exercised on the REAL schema in
 * backend/tests/realschema/qaG_runtime_control_tower.test.ts; here the TypeScript callers are attacked.
 *
 *   6  a dispatcher (the production createSalesNavDispatcher) claims and executes a synthetic job end to end
 *   7  both engines use the SAME lease + fencing: worker vs extension for one run; a fenced engine changes nothing
 *   8  worker restart: a new process (new boot nonce) never re-reads a page the dead one may have read
 *   9  extension disconnection never falls back to Playwright on its own (no handoff, no re-route by resubmit)
 *   10 uncertain execution (read threw after navigation / deadline / lost record) is never blindly retried
 *   11 entitlement unavailable at claim: nothing reserved, run stays dispatchable; 5 in a row -> resumable pause
 *   17 the SAME page through the extension's HTTP /pages and through the worker gives the SAME PI result
 *   18 operator recovery: paused / unknown runs are never picked up by the worker (no automatic resend); the worker
 *      source never resumes, reconciles or re-selects
 *   +  two worker replicas racing for one run; heavy duplicate ticks
 */
import * as fs from 'fs';
import * as path from 'path';
import { createSalesNavDispatcher, UNAVAILABLE_PAUSE_AFTER, type DriveReport } from '../../services/workerDispatch/salesNavDispatchLoop';
import type { EntitlementPort, ReaderSessionPort } from '../../services/workerDispatch/salesNavDispatchPorts';
import { workerIdentity } from '../../services/workerDispatch/workerIdentity';
import { decideNextPage, driveRunUnderLease, submitPage, type EngineReadPage } from '../../services/salesNav/loop';
import { claimRunLease, selectRunEngine, workerLeaseOwner } from '../../services/salesNav/runLease';
import { bindSalesNavMember, resumeSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { leaseHandler, nextHandler, pagesHandler } from '../../apiHandlers/salesNav/extensionRoutes';
import { submitSalesNavExtraction } from '../../services/automationControlPlane/salesNavEngineSelection';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-qag-wd';
const USER = 'user-qag-wd';
const LIST = 'https://www.linkedin.com/sales/lists/people/919191';
const memberOf = (i: number) => `ACoAAAqaGwd0000${String(i).padStart(5, '0')}`;
const urn = (m: string) => `urn:li:fsd_profile:${m}`;
const leadKey = (p: number, i: number) => `ACwAAAqaGlead${String(p).padStart(3, '0')}${String(i).padStart(12, '0')}`;
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const allow: EntitlementPort = async () => ({ decision: 'allowed' });
const eligible = { forMember: async () => ({ eligible: true as const, sessionRef: 'rpa_sessions:linkedin:x' }) };
const governanceOpen = async () => ({ decision: 'open' as const });

/** Two pages: page 0 (2 leads, more), page 1 (1 lead, last). */
const pagedRead = (reads: number[]): EngineReadPage => async (cmd) => {
  reads.push(cmd.pageIndex);
  const leads = cmd.pageIndex === 0 ? [{ lead_key: leadKey(0, 1), full_name: 'A' }, { lead_key: leadKey(0, 2), full_name: 'B' }] : [{ lead_key: leadKey(1, 1), full_name: 'C' }];
  return { finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: cmd.pageIndex === 0, listTotal: 3, leads, readerVersion: 'snr-1' };
};

async function world() {
  const db = fakeDb();
  let now = new Date('2026-11-29T12:00:00Z');
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingested: any[] = [];
  const ingest = jest.fn(async ({ records }: any) => { ingested.push(...records); return { outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }; });
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const loopDeps = { store, gate: OPEN, governance: OPEN, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  let n = 0;
  const assigned = async (engine: 'rpa' | 'extension' = 'rpa', org = ORG) => {
    const m = memberOf(++n);
    const c = { organizationId: org, initiatedBy: `${USER}-${n}` };
    await bindSalesNavMember(c, 'extension', m, { table: db.table });
    const r = await startSalesNavRun(c, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: clock });
    if (!('runId' in r)) throw new Error('no run');
    const sel = await selectRunEngine(c, r.runId, { engine, reason: engine === 'rpa' ? 'playwright_eligible' : 'extension_eligible', detail: null }, store);
    if (sel.outcome !== 'selected') throw new Error(sel.outcome);
    for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; }
    return { runId: r.runId, member: m, ctx: c, row: () => db.t.salesnav_extraction_runs.find((x) => x.id === r.runId)! };
  };
  return { db, store, rpc, quota, ingest, ingested, screen, loopDeps, assigned, clock, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
type W = Awaited<ReturnType<typeof world>>;

function reader(readPage: EngineReadPage, opened: string[] = []): ReaderSessionPort & { closed: number } {
  const port = {
    closed: 0,
    ready: async () => true,
    open: async (i: { organizationId: string; memberId: string }) => {
      opened.push(`${i.organizationId}/${i.memberId}`);
      return { ok: true as const, session: { readPage, observedMemberId: urn(i.memberId), readerVersion: 'snr-1', close: async () => { port.closed += 1; } } };
    },
  };
  return port;
}
function dispatcher(w: W, readPage: EngineReadPage, over: Record<string, unknown> = {}, id = { workerId: 'qag-wkr', bootNonce: 'bootqag001' }) {
  const reports: DriveReport[] = [];
  const opened: string[] = [];
  const d = createSalesNavDispatcher({
    identity: workerIdentity(id)!, table: w.db.table, sessions: eligible, governance: governanceOpen, entitlement: allow,
    readerSession: reader(readPage, opened), loopDeps: w.loopDeps, now: w.clock, paceMs: 0, report: (r) => reports.push(r),
    heartbeatWrite: async () => ({ error: null }), ...over,
  } as never);
  return { d, reports, opened };
}
async function tickAndIdle(d: ReturnType<typeof createSalesNavDispatcher>) { const t = await d.tick(); await d.idle(); return t; }

// =====================================================================================================================
describe('6. the durable worker claims and executes a synthetic job end to end', () => {
  it('the dispatcher finds the Control Tower assignment, claims it, reads every page, records them, completes, releases', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    const { d, reports, opened } = dispatcher(w, pagedRead(reads));
    const t = await tickAndIdle(d);
    expect(t).toMatchObject({ candidates: 1, started: 1 });
    expect(reads).toEqual([0, 1]);
    expect(opened).toEqual([`${ORG}/${a.member}`]);
    expect(a.row()).toMatchObject({ status: 'completed', pages_read: 2, lease_owner: null, pending_page_index: null });
    expect(w.ingested.map((r) => r.lead_key ?? r.leadKey ?? JSON.stringify(r)).length).toBe(3);
    expect(reports[0]).toMatchObject({ runId: a.runId, pagesSubmitted: 2, stoppedBy: 'stop:completed' });
    // a second tick has nothing left: the completed row is not a candidate
    expect(await tickAndIdle(d)).toMatchObject({ candidates: 0, started: 0 });
  });
  it('CONTROL: the extension-assigned run is NOT a worker job (scan + claim both refuse it)', async () => {
    const w = await world();
    const a = await w.assigned('extension');
    const reads: number[] = [];
    const { d } = dispatcher(w, pagedRead(reads));
    expect(await tickAndIdle(d)).toMatchObject({ candidates: 0 });
    // even a direct drive by a worker owner is refused by the lease (engine_not_selected)
    const r = await driveRunUnderLease(a.ctx, a.runId, { engine: 'rpa', owner: workerLeaseOwner('x', 'bootx0001')!, readPage: pagedRead(reads), readerVersion: 'snr-1', attestedMemberId: urn(a.member) }, w.loopDeps);
    expect(r.stoppedBy).toBe('lease:engine_not_selected');
    expect(reads).toEqual([]);
  });
});

// =====================================================================================================================
describe('7. one lease + fencing for both engines; races', () => {
  it('two worker REPLICAS ticking at once over the same run: exactly one drives, every page is read once', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    const r1 = dispatcher(w, pagedRead(reads), {}, { workerId: 'replica-1', bootNonce: 'boot111111' });
    const r2 = dispatcher(w, pagedRead(reads), {}, { workerId: 'replica-2', bootNonce: 'boot222222' });
    await Promise.all([r1.d.tick(), r2.d.tick(), r1.d.tick(), r2.d.tick()]);
    await Promise.all([r1.d.idle(), r2.d.idle()]);
    expect(reads.sort()).toEqual([0, 1]);
    const stops = [...r1.reports, ...r2.reports].map((r) => r.stoppedBy);
    expect(stops.filter((s) => s === 'stop:completed')).toHaveLength(1);
    expect(stops.filter((s) => s !== 'stop:completed').every((s) => /^lease:(held_by_other|run_not_running)/.test(s))).toBe(true);
    expect(a.row().pages_read).toBe(2);
  });

  it('worker vs EXTENSION for one rpa run: the extension claim is refused (engine_not_selected) while the worker drives', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const ext = { auth: async () => ({ session: { userId: a.ctx.initiatedBy, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), gate: OPEN, governance: OPEN as never, legalCleared: () => true, store: w.store, secretFor: () => 'test-only', now: w.clock };
    const res: any = { status(c: number) { this._s = c; return this; }, json(b: unknown) { this._j = b; return this; }, setHeader() {} };
    const reads: number[] = [];
    const { d } = dispatcher(w, pagedRead(reads));
    await Promise.all([d.tick(), leaseHandler({ method: 'POST', query: { id: a.runId }, body: { action: 'claim', leaseInstance: 'inst-qagext01' }, headers: {} } as never, res, ext as never)]);
    await d.idle();
    expect(res._j).toMatchObject({ outcome: 'engine_not_selected' });
    expect(a.row()).toMatchObject({ status: 'completed', pages_read: 2 });
  });

  it('a FENCED holder (superseded generation) can neither reserve nor record: /next and /pages refuse LEASE_FENCED, nothing ingested', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const oldOwner = workerLeaseOwner('old', 'bootold001')!;
    const c1 = await claimRunLease(a.ctx, a.runId, { engine: 'rpa', owner: oldOwner }, w.store);
    expect(c1.outcome).toBe('claimed');
    const d0 = await decideNextPage(a.ctx, a.runId, { route: 'rpa', attestedMemberId: urn(a.member), lease: { owner: oldOwner, generation: c1.generation } }, w.loopDeps);
    expect(d0).toMatchObject({ kind: 'read', pageIndex: 0 });
    // the old holder's lease lapses WITH its reservation; a new holder appears: the claim SQL closes the page as uncertain
    w.advance(200_000);
    const c2 = await claimRunLease(a.ctx, a.runId, { engine: 'rpa', owner: workerLeaseOwner('new', 'bootnew001')! }, w.store);
    expect(c2.outcome).toBe('reconciliation_required');
    // the old holder now reports its page: refused (fenced), nothing ingested, the run stays unknown/response_lost
    const late = await submitPage(a.ctx, a.runId, { route: 'rpa', pageIndex: 0, finalUrl: (d0 as any).pageUrl, outcome: 'ok', hasNextPage: true, listTotal: 3,
      leads: [{ lead_key: leadKey(0, 1), full_name: 'A' }], readerVersion: 'snr-1', attestedMemberId: urn(a.member), lease: { owner: oldOwner, generation: c1.generation } }, w.loopDeps);
    expect(late).toMatchObject({ kind: 'refusal' });
    expect(w.ingest).not.toHaveBeenCalled();
    expect(a.row()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, pages_read: 0 });
  });
});

// =====================================================================================================================
describe('8. worker restart cannot duplicate execution', () => {
  it('the process dies MID-READ (reservation outstanding): the restarted worker closes the run response_lost and reads NOTHING', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    let hang: () => void = () => undefined;
    const reads: number[] = [];
    const dying: EngineReadPage = async (cmd) => { reads.push(cmd.pageIndex); await new Promise<void>((r) => { hang = r; }); throw new Error('process gone'); };
    const first = dispatcher(w, dying, { readDeadlineMs: 0 }, { workerId: 'qag-wkr', bootNonce: 'bootdead01' });
    void first.d.tick();
    for (let i = 0; i < 50 && reads.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(reads).toEqual([0]);
    expect(a.row().pending_page_index).toBe(0);
    // the process is gone (its promise is abandoned); the lease lapses
    w.advance(5 * 60_000);
    const reads2: number[] = [];
    const second = dispatcher(w, pagedRead(reads2), {}, { workerId: 'qag-wkr', bootNonce: 'bootnew002' });
    await tickAndIdle(second.d);
    expect(reads2).toEqual([]);
    expect(a.row()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, pages_read: 0 });
    expect(second.reports[0].stoppedBy).toBe('lease:reconciliation_required');
    hang();
  });
  it('CONTROL: the process dies BETWEEN pages (page 0 recorded, nothing reserved): the restarted worker continues at page 1 only', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    const first = dispatcher(w, pagedRead(reads), { maxPagesPerDrive: 1 }, { workerId: 'qag-wkr', bootNonce: 'bootdead02' });
    await tickAndIdle(first.d);
    expect(a.row()).toMatchObject({ status: 'running', pages_read: 1, next_page_index: 1, lease_owner: null });
    const second = dispatcher(w, pagedRead(reads), {}, { workerId: 'qag-wkr', bootNonce: 'bootnew003' });
    await tickAndIdle(second.d);
    expect(reads).toEqual([0, 1]);
    expect(a.row()).toMatchObject({ status: 'completed', pages_read: 2 });
  });
});

// =====================================================================================================================
describe('9. extension disconnection cannot cause an unsafe fallback', () => {
  it('an extension run whose extension vanished (lease lapsed) is never taken by the worker and never re-routed by a resubmit', async () => {
    const w = await world();
    const a = await w.assigned('extension');
    const extOwner = 'ext:qagdisconnect.inst-1';
    expect((await claimRunLease(a.ctx, a.runId, { engine: 'extension', owner: extOwner }, w.store)).outcome).toBe('claimed');
    w.advance(10 * 60_000);   // the extension is gone; its lease lapsed
    const reads: number[] = [];
    const { d } = dispatcher(w, pagedRead(reads));
    expect(await tickAndIdle(d)).toMatchObject({ candidates: 0 });
    expect(reads).toEqual([]);
    // the customer submits the same list again: the SAME run is returned, its engine unchanged (no silent re-route)
    const r = await submitSalesNavExtraction({ v: 1, source: 'manual', organizationId: ORG, actingUserId: a.ctx.initiatedBy!, provider: 'linkedin_sales_navigator',
      url: LIST, workflow: null, idempotencyKey: null, requestedPolicy: 'interactive' }, { gate: OPEN, governance: OPEN as never, store: w.store,
      entitlement: { decide: async () => ({ decision: 'allowed' }) }, availability: { rpa: { eligibilityFor: async () => ({ eligible: true }) }, extension: { eligibilityFor: async () => ({ eligible: false, reason: 'no_live_session' }) } } });
    expect(r).toMatchObject({ outcome: 'existing_run', runId: a.runId, engine: 'extension' });
    expect(a.row().active_route).toBe('extension');
  });
  it('disconnect WITH a reserved page: the extension\'s own re-claim closes the page uncertain - it is never re-read', async () => {
    const w = await world();
    const a = await w.assigned('extension');
    const owner = 'ext:qagdisconnect.inst-2';
    const c = await claimRunLease(a.ctx, a.runId, { engine: 'extension', owner }, w.store);
    await decideNextPage(a.ctx, a.runId, { route: 'extension', attestedMemberId: urn(a.member), lease: { owner, generation: c.generation } }, w.loopDeps);
    expect(a.row().pending_page_index).toBe(0);
    w.advance(10 * 60_000);
    const again = await claimRunLease(a.ctx, a.runId, { engine: 'extension', owner: 'ext:qagdisconnect.inst-3' }, w.store);
    expect(again.outcome).toBe('reconciliation_required');
    expect(a.row()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  });
});

// =====================================================================================================================
describe('10. uncertain execution is never blindly retried', () => {
  it.each([
    ['the read throws AFTER navigation', { read: (async () => { throw new Error('socket hang up'); }) as EngineReadPage, extra: {} }, 'read_failed'],
    ['the read overruns its deadline', { read: (() => new Promise(() => undefined)) as EngineReadPage, extra: { readDeadlineMs: 20 } }, 'read_deadline'],
  ])('%s -> page recorded unknown/page_unconfirmed, run closed; the next tick does not pick it up', async (_n, o, stoppedBy) => {
    const w = await world();
    const a = await w.assigned('rpa');
    const { d, reports } = dispatcher(w, o.read, o.extra);
    await tickAndIdle(d);
    expect(reports[0].stoppedBy).toBe(stoppedBy);
    expect(a.row()).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed' });
    expect(w.ingest).not.toHaveBeenCalled();
    expect(await tickAndIdle(d)).toMatchObject({ candidates: 0 });
  });
  it('a page whose RECORD failed (store write error after the read): the lease cannot be released over the reservation; later the run closes response_lost', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    // the 074 consume succeeds, the page record write fails: recordSalesNavPage -> store_unreadable
    const failingTable = (name: string) => {
      const b = w.db.table(name);
      if (name !== 'salesnav_extraction_runs') return b;
      const orig = b.update;
      b.update = (patch: any) => (patch && 'pages_read' in patch ? (() => { const x: any = { eq: () => x, in: () => x, is: () => x, lt: () => x, gt: () => x, gte: () => x, select: () => x, limit: () => x, then: (r: any) => r({ data: null, error: { message: 'down' }, status: 500 }) }; return x; })() : orig(patch));
      return b;
    };
    const loopDeps = { ...w.loopDeps, store: { ...w.store, table: failingTable } };
    const reads: number[] = [];
    const { d, reports } = dispatcher(w, pagedRead(reads), { loopDeps });
    await tickAndIdle(d);
    expect(reads).toEqual([0]);
    expect(reports[0].released).toBe(false);
    expect(a.row()).toMatchObject({ status: 'running', pending_page_index: 0, pages_read: 0 });
    // a later worker (healthy store) after the lease lapsed: closes it uncertain, re-reads nothing
    w.advance(5 * 60_000);
    const reads2: number[] = [];
    const again = dispatcher(w, pagedRead(reads2), {}, { workerId: 'qag-wkr', bootNonce: 'bootlater1' });
    await tickAndIdle(again.d);
    expect(reads2).toEqual([]);
    expect(a.row()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  });
  it('a paused run holding an uncertain page cannot be resumed (reconciliation_required)', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    Object.assign(a.row(), { status: 'paused_engine_unavailable', status_code: 'engine_offline', uncertain_page_index: 0 });
    expect(await resumeSalesNavRun(a.ctx, { runId: a.runId }, w.store)).toEqual({ resumed: false, reason: 'reconciliation_required' });
    expect(a.row().status).toBe('paused_engine_unavailable');
  });
});

// =====================================================================================================================
describe('11. entitlement unavailable at claim blocks new work and does not destroy the run', () => {
  it('unavailable: released, NOTHING reserved, the run stays running+rpa (dispatchable); the 5th in a row pauses it resumably', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    const { d, reports } = dispatcher(w, pagedRead(reads), { entitlement: (async () => ({ decision: 'unavailable', reason: 'plan_unreadable' })) as EntitlementPort });
    for (let i = 1; i < UNAVAILABLE_PAUSE_AFTER; i++) {
      await tickAndIdle(d);
      expect(a.row()).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, pending_page_index: null });
      w.advance(16 * 60_000);   // past the backoff
    }
    await tickAndIdle(d);
    expect(reports).toHaveLength(UNAVAILABLE_PAUSE_AFTER);
    expect(reports.slice(0, -1).every((r) => r.stoppedBy === 'release:entitlement_unavailable')).toBe(true);
    expect(a.row()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline', uncertain_page_index: null });
    expect(reads).toEqual([]);
    expect(w.quota).not.toHaveBeenCalled();
    // resumable: the customer's resume (store level) brings it back once entitlement is readable
    expect(await resumeSalesNavRun(a.ctx, { runId: a.runId }, w.store)).toMatchObject({ resumed: true });
  });
  it('a THROWING entitlement port is unavailable too (never "allowed")', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    const { d } = dispatcher(w, pagedRead(reads), { entitlement: (async () => { throw new Error('down'); }) as never });
    await tickAndIdle(d);
    expect(reads).toEqual([]);
    expect(a.row()).toMatchObject({ status: 'running', lease_owner: null });
  });
  it('CONTROL: allowed -> the same run is read', async () => {
    const w = await world();
    const a = await w.assigned('rpa');
    const reads: number[] = [];
    await tickAndIdle(dispatcher(w, pagedRead(reads)).d);
    expect(reads).toEqual([0, 1]);
    expect(a.row().status).toBe('completed');
  });
});

// =====================================================================================================================
describe('17. both engines produce equivalent PI results for the same page', () => {
  const LEADS = [
    { lead_key: leadKey(7, 1), full_name: 'Ada Synthetic', title: 'CTO', company_name: 'Synthetic Co' },
    { lead_key: leadKey(7, 2), full_name: 'Bo Synthetic', title: 'VP', company_name: 'Synthetic Co' },
    { lead_key: 'urn:li:fs_salesProfile:(ACwAAAbad,NAME_SEARCH,x)', full_name: 'Bad Key' },   // per-lead invalid (full URN) -> dropped + counted
    { lead_key: leadKey(7, 1), full_name: 'Ada Synthetic', title: 'CTO', company_name: 'Synthetic Co' },  // in-page duplicate
  ];
  const strip = (records: any[]) => records.map((r) => { const { capture_transport: _t, ...rest } = r; return JSON.stringify(rest, Object.keys(rest).sort()); });

  async function viaExtension(leads: unknown[]) {
    const w = await world();
    const a = await w.assigned('extension');
    const ext = { auth: async () => ({ session: { userId: a.ctx.initiatedBy, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), gate: OPEN, governance: OPEN as never, legalCleared: () => true, store: w.store,
      screen: w.screen as never, ingest: w.ingest as never, secretFor: () => 'test-only', now: w.clock };
    const mk = () => { const res: any = { status(c: number) { res._s = c; return res; }, json(b: unknown) { res._j = b; return res; }, setHeader() {} }; return res; };
    const l = mk();
    await leaseHandler({ method: 'POST', query: { id: a.runId }, body: { action: 'claim', leaseInstance: 'inst-qagpar01' }, headers: {} } as never, l, ext as never);
    const lease = { leaseInstance: 'inst-qagpar01', leaseGeneration: l._j.leaseGeneration };
    const n = mk();
    await nextHandler({ method: 'POST', query: { id: a.runId }, body: { attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: urn(a.member), ...lease }, headers: {} } as never, n, ext as never);
    const p = mk();
    await pagesHandler({ method: 'POST', query: { id: a.runId }, headers: {}, body: { pageIndex: 0, finalUrl: n._j.pageUrl ?? n._j.envelope?.pageUrl ?? n._j.page_url,
      outcome: 'ok', hasNextPage: false, listTotal: 2, leads, reader_version: 'snr-1', attestedMemberId: urn(a.member), ...lease } } as never, p, ext as never);
    return { w, a, status: p._s, body: p._j, next: n._j };
  }
  async function viaWorker(leads: unknown[]) {
    const w = await world();
    const a = await w.assigned('rpa');
    const read: EngineReadPage = async (cmd) => ({ finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: false, listTotal: 2, leads, readerVersion: 'snr-1' });
    await tickAndIdle(dispatcher(w, read).d);
    return { w, a };
  }
  const COUNTS = ['pages_read', 'leads_read', 'accepted', 'rejected', 'created_count', 'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused', 'status', 'status_code'];

  it('same page -> the same run counters and the same ingested records (only the transport label differs)', async () => {
    const e = await viaExtension(LEADS);
    expect(e.next).toMatchObject({ command: 'read' });
    expect(e.status).toBe(200);
    const k = await viaWorker(LEADS);
    const pick = (r: any) => Object.fromEntries(COUNTS.map((c) => [c, r[c]]));
    expect(pick(k.a.row())).toEqual(pick(e.a.row()));
    expect(e.a.row()).toMatchObject({ accepted: 2, rejected: 1, status: 'completed' });
    expect(strip(k.w.ingested)).toEqual(strip(e.w.ingested));
    expect(k.w.ingested.map((r) => r.capture_transport)).toEqual(['rpa', 'rpa']);
    expect(e.w.ingested.map((r) => r.capture_transport)).toEqual(['extension', 'extension']);
  });
  it.each([
    ['a __proto__ key inside a lead (envelope)', [JSON.parse('{"lead_key":"ACwAAAqaGlead007000000000001","__proto__":{"polluted":1}}')]],
    ['more leads than the reservation (envelope)', Array.from({ length: 26 }, (_, i) => ({ lead_key: leadKey(8, i + 1), full_name: `L${i}` }))],
  ])('%s -> BOTH engines record the page unknown/page_unconfirmed and ingest nothing', async (_n, leads) => {
    const e = await viaExtension(leads);
    const k = await viaWorker(leads);
    for (const x of [e, k]) {
      expect(x.a.row()).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed', accepted: 0 });
      expect(x.w.ingest).not.toHaveBeenCalled();
    }
    expect(({} as any).polluted).toBeUndefined();
  });
});

// =====================================================================================================================
describe('18. operator recovery never triggers an automatic resend', () => {
  it.each(['paused_engine_unavailable', 'auth_expired', 'paused_daily_cap', 'unknown', 'refused', 'queued'])(
    'a run in %s is never a worker candidate (no automatic resume / resend)', async (status) => {
      const w = await world();
      const a = await w.assigned('rpa');
      Object.assign(a.row(), { status, status_code: status === 'queued' ? null : 'x' });
      const reads: number[] = [];
      expect(await tickAndIdle(dispatcher(w, pagedRead(reads)).d)).toMatchObject({ candidates: 0, started: 0 });
      expect(reads).toEqual([]);
    });
  it('source: the worker dispatch modules never resume, reconcile, hand off, select an engine or create a run', () => {
    const dir = path.resolve(__dirname, '../../services/workerDispatch');
    const banned = /\b(resumeSalesNavRun|resumeExtraction|reconcileRunPage|reconcileUncertainRunPage|handoffRunLease|selectRunEngine|startSalesNavRun|submitSalesNavExtraction)\s*\(/;
    const hits = fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')
      .some((l) => !/^\s*(\/\/|\*)/.test(l) && banned.test(l)));
    expect(hits).toEqual([]);
    // CONTROL: the pattern does match a real call (so an empty result is not a broken regex)
    expect(banned.test('  await resumeSalesNavRun(ctx, x)')).toBe(true);
  });
});
