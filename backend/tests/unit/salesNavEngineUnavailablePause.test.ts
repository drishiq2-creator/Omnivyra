/**
 * Workstream D - the resumable ENGINE STOP (paused_engine_unavailable: lease_unconfirmed | engine_offline).
 *
 * Before: when the extension's lease renewal deadline passed before it opened the reserved page, the only safe report
 * was /close {failed, transport_error, pageDisposition: not_attempted}: the run ENDED and the user had to start over.
 * After: /pause {paused_engine_unavailable, lease_unconfirmed, pageDisposition: not_attempted} PAUSES it (resumable,
 * no uncertain page); without not_attempted the page is uncertain and resume waits for reconciliation.
 *
 * REAL routes / loop / store over the shared fake 073 store and the lease double (which follows 20270315000020; the
 * SQL itself is replayed on the real schema in backend/tests/realschema/salesnav_engine_unavailable_pause.test.ts).
 */
import { closeHandler, leaseHandler, nextHandler, pauseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { isAllowedPause, SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES } from '../../services/salesNav/contract';
import { reconcileRunPage } from '../../services/salesNav/runLease';
import { bindSalesNavMember, closeSalesNavRun, findOpenRun, resumeSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAengineStop0001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/4713';
const LIST2 = 'https://www.linkedin.com/sales/lists/people/4714';
const T0 = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-wsd-00001';
const OPERATOR = '44444444-4444-4444-8444-444444444444';

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body } as any, res };
}

async function world() {
  const db = fakeDb();
  let now = T0;
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true,
    store, screen: jest.fn() as never, ingest: jest.fn() as never, secretFor: () => 'test-only-secret', now: clock,
  };
  return { db, rpc, store, extDeps, runId: r.runId, run: () => db.t.salesnav_extraction_runs[0], clock,
    advance: (s: number) => { now = new Date(now.getTime() + s * 1000); } };
}
type W = Awaited<ReturnType<typeof world>>;
const held = (gen = 1) => ({ leaseGeneration: gen, leaseInstance: INSTANCE });
async function claimAndReserve(w: W) {
  const l = call({ action: 'claim', leaseInstance: INSTANCE }, { id: w.runId });
  await leaseHandler(l.req, l.res, w.extDeps);
  expect(l.res._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
  const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, ...held() }, { id: w.runId });
  await nextHandler(n.req, n.res, w.extDeps);
  expect(n.res._json.command).toBe('read');
  expect(w.run().pending_page_index).toBe(0);
}
async function pause(w: W, body: Record<string, unknown>) {
  const p = call(body, { id: w.runId });
  await pauseHandler(p.req, p.res, w.extDeps);
  return p.res;
}
const STOP = { status: 'paused_engine_unavailable', code: 'lease_unconfirmed' };

describe('the contract vocabulary', () => {
  it('paused_engine_unavailable is resumable and open, with exactly two codes', () => {
    expect(SALESNAV_RESUMABLE_STATUSES).toContain('paused_engine_unavailable');
    expect(SALESNAV_OPEN_STATUSES).toContain('paused_engine_unavailable');
    expect(isAllowedPause('paused_engine_unavailable', 'lease_unconfirmed')).toBe(true);
    expect(isAllowedPause('paused_engine_unavailable', 'engine_offline')).toBe(true);
    expect(isAllowedPause('paused_engine_unavailable', 'checkpoint')).toBe(false);
    expect(isAllowedPause('paused_engine_unavailable', 'transport_error')).toBe(false);
  });
});

describe('the lease renewal deadline passed before the page was opened', () => {
  it('the scenario exists (control for the fix): today\'s /close {failed, transport_error, not_attempted} ENDS the run', async () => {
    const w = await world();
    await claimAndReserve(w);
    const c = call({ status: 'failed', code: 'transport_error', ...held(), pageDisposition: 'not_attempted' }, { id: w.runId });
    await closeHandler(c.req, c.res, w.extDeps);
    expect(c.res._json).toEqual({ closed: true, pageDisposition: 'not_attempted' });
    expect(w.run()).toMatchObject({ status: 'failed', status_code: 'transport_error' });
    expect(w.run().closed_at).not.toBeNull();
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: false, reason: 'run_not_paused' });
  });

  it('/pause {paused_engine_unavailable, lease_unconfirmed, not_attempted}: PAUSED, no uncertain page, lease released; resume -> running at the same page', async () => {
    const w = await world();
    await claimAndReserve(w);
    const r = await pause(w, { ...STOP, ...held(), pageDisposition: 'not_attempted' });
    expect(r._status).toBe(200);
    expect(r._json).toEqual({ paused: true, pageDisposition: 'not_attempted' });
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', closed_at: null,
      pending_page_index: null, uncertain_page_index: null, lease_owner: null, lease_generation: 2, next_page_index: 0 });
    expect(w.rpc.calls).toContain('salesnav_run_lease_stop_not_attempted');
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
    expect(w.run()).toMatchObject({ status: 'running', status_code: null });
  });

  it('engine_offline is accepted the same way', async () => {
    const w = await world();
    await claimAndReserve(w);
    expect((await pause(w, { status: 'paused_engine_unavailable', code: 'engine_offline', ...held(), pageDisposition: 'not_attempted' }))._json)
      .toEqual({ paused: true, pageDisposition: 'not_attempted' });
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline' });
  });

  it('WITHOUT not_attempted the page is uncertain: resume is refused until reconciliation; confirmed_not_sent clears it, then resume works', async () => {
    const w = await world();
    await claimAndReserve(w);
    expect((await pause(w, { ...STOP, ...held() }))._json).toEqual({ paused: true });
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: 0 });
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_stop_not_attempted');
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: false, reason: 'reconciliation_required' });
    const rec = await reconcileRunPage(ctx, w.runId, { actor: OPERATOR, pageIndex: 0, resolution: 'confirmed_not_sent', expectedGeneration: Number(w.run().lease_generation) }, w.store);
    expect(rec.outcome).toBe('cleared');
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: null });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
  });

  it('reconcile outcome_unknown on such a pause closes it unknown/response_lost', async () => {
    const w = await world();
    await claimAndReserve(w);
    await pause(w, { ...STOP, ...held() });
    const rec = await reconcileRunPage(ctx, w.runId, { actor: OPERATOR, pageIndex: 0, resolution: 'outcome_unknown', expectedGeneration: Number(w.run().lease_generation) }, w.store);
    expect(rec.outcome).toBe('closed_unknown');
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost' });
  });

  it('refusals: a wrong code, the server-only daily-cap pause, an unfenced caller and a lapsed lease change nothing', async () => {
    const w = await world();
    await claimAndReserve(w);
    expect((await pause(w, { status: 'paused_engine_unavailable', code: 'checkpoint', ...held(), pageDisposition: 'not_attempted' }))._json).toMatchObject({ error: 'CODE_NOT_ALLOWED' });
    expect((await pause(w, { status: 'paused_daily_cap', code: 'daily_cap', ...held() }))._json).toMatchObject({ error: 'CODE_NOT_ALLOWED' });
    expect((await pause(w, { ...STOP, ...held(9), pageDisposition: 'not_attempted' }))._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0, lease_generation: 1 });
    w.advance(200);
    expect((await pause(w, { ...STOP, ...held(), pageDisposition: 'not_attempted' }))._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
  });
});

describe('a paused_engine_unavailable run is OPEN: it keeps the member slot, answers /next paused, and can be cancelled', () => {
  it('findOpenRun finds it; a second run for the member is refused; /next says paused; Cancel closes it', async () => {
    const w = await world();
    await claimAndReserve(w);
    await pause(w, { ...STOP, ...held(), pageDisposition: 'not_attempted' });
    const open = await findOpenRun(ORG, M1, w.store);
    expect(open && open !== 'unreadable' ? open.id : null).toBe(w.runId);
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST2 }, { table: w.db.table, now: w.clock })).toMatchObject({ refused: 'run_already_open' });
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(n.res._json).toMatchObject({ command: 'paused', status: 'paused_engine_unavailable', code: 'lease_unconfirmed' });
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, w.store)).toBe('ok');
    expect(w.run()).toMatchObject({ status: 'cancelled' });
  });
});
