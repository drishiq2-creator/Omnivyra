/**
 * Review 3 of the Sales Navigator run lease (2026-11-28): one describe per finding (R3-n), each against the REAL loop /
 * store / routes over the shared fake 073 store (salesNavFakeDb, whose filters apply) and the lease double
 * (salesNavLeaseFake, which follows the 20270315000020 SQL; the SQL itself is proven on the real schema in
 * backend/tests/realschema/salesnav_lease_review3.test.ts). Synthetic only: no LinkedIn, no network.
 * Every refusal is paired with a CONTROL (the same call that is allowed).
 */
import {
  closeHandler, leaseHandler, nextHandler, pauseHandler, type SalesNavExtensionDeps,
} from '../../apiHandlers/salesNav/extensionRoutes';
import { extensionLeaseOwner, SALESNAV_RUN_LEASE_TTL_SECONDS } from '../../services/salesNav/runLease';
import { bindSalesNavMember, isNeverStartedRun, resumeSalesNavRun, startSalesNavRun, toRunStatusView } from '../../services/salesNav/store';
import { runMessage } from '../../../components/prospects/salesnav/SalesNavExtract';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAreviewThree001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/4712';
const T0 = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-r3-00001';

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
  const ingest = jest.fn();
  const screen = jest.fn();
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true,
    store, screen: screen as never, ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock,
  };
  return {
    db, quota, rpc, store, extDeps, runId: r.runId,
    run: () => db.t.salesnav_extraction_runs[0],
    advance: (s: number) => { now = new Date(now.getTime() + s * 1000); },
  };
}
type W = Awaited<ReturnType<typeof world>>;
const held = (gen = 1, instance = INSTANCE) => ({ leaseGeneration: gen, leaseInstance: instance });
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
  const p = call({ status: 'auth_expired', code: 'checkpoint', ...body }, { id: w.runId });
  await pauseHandler(p.req, p.res, w.extDeps);
  return p.res;
}

describe('R3-3 / W3: an engine-reported pause / close may say its reserved page was NOT attempted', () => {
  it('the scenario exists: today an auth_expired pause with a page reserved strands the run (uncertain page, resume refused)', async () => {
    const w = await world();
    await claimAndReserve(w);
    const r = await pause(w, held());
    expect(r._json).toEqual({ paused: true });
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: 0 });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: false, reason: 'reconciliation_required' });
  });
  it('live holder + pageDisposition not_attempted: reservation released, NO uncertain page, lease released, the run resumes', async () => {
    const w = await world();
    await claimAndReserve(w);
    const r = await pause(w, { ...held(), pageDisposition: 'not_attempted' });
    expect(r._status).toBe(200);
    expect(r._json).toEqual({ paused: true, pageDisposition: 'not_attempted' });
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint', pending_page_index: null,
      uncertain_page_index: null, lease_owner: null, lease_generation: 2 });
    expect(w.rpc.calls).toContain('salesnav_run_lease_stop_not_attempted');
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
  });
  it('CONTROL: pageDisposition attempted (or absent) = today\'s behaviour (uncertain)', async () => {
    const w = await world();
    await claimAndReserve(w);
    expect((await pause(w, { ...held(), pageDisposition: 'attempted' }))._json).toEqual({ paused: true });
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: 0 });
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_stop_not_attempted');
  });
  it('an UNFENCED / stale caller\'s not_attempted is ignored: refused LEASE_FENCED, nothing changes (another instance, a stale generation)', async () => {
    const w = await world();
    await claimAndReserve(w);
    const other = await pause(w, { ...held(1, 'inst-r3-other1'), pageDisposition: 'not_attempted' });
    expect(other._json).toMatchObject({ error: 'LEASE_FENCED' });
    const stale = await pause(w, { ...held(9), pageDisposition: 'not_attempted' });
    expect(stale._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0, uncertain_page_index: null, lease_generation: 1 });
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_stop_not_attempted');
  });
  it('a LAPSED lease: refused (fail safe), the page is never released as not attempted', async () => {
    const w = await world();
    await claimAndReserve(w);
    w.advance(SALESNAV_RUN_LEASE_TTL_SECONDS + 1);
    const r = await pause(w, { ...held(), pageDisposition: 'not_attempted' });
    expect(r._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
  });
  it('the SQL refuses (the run moved between the route\'s check and the write): falls back to today\'s stop (uncertain)', async () => {
    const w = await world();
    await claimAndReserve(w);
    // the function answers page_mismatch (as if the reservation changed under it): the fallback is the fenced ordinary pause
    const real = w.store.rpc as any;
    const deps: SalesNavExtensionDeps = { ...w.extDeps, store: { ...w.store, rpc: (async (fn: string, a: any) => (fn === 'salesnav_run_lease_stop_not_attempted'
      ? { data: [{ outcome: 'page_mismatch', generation: 1, expires_at: null, engine: 'extension' }], error: null, status: 200 }
      : real(fn, a))) as never } };
    const p = call({ status: 'auth_expired', code: 'checkpoint', ...held(), pageDisposition: 'not_attempted' }, { id: w.runId });
    await pauseHandler(p.req, p.res, deps);
    expect(p.res._json).toEqual({ paused: true });
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: 0 });
  });
  it('/close with not_attempted (route-reportable terminal): closed, no uncertain page; CONTROL: without it the page is recorded', async () => {
    const w = await world();
    await claimAndReserve(w);
    const c = call({ status: 'failed', code: 'transport_error', ...held(), pageDisposition: 'not_attempted' }, { id: w.runId });
    await closeHandler(c.req, c.res, w.extDeps);
    expect(c.res._json).toEqual({ closed: true, pageDisposition: 'not_attempted' });
    expect(w.run()).toMatchObject({ status: 'failed', status_code: 'transport_error', uncertain_page_index: null, pending_page_index: null });
    const w2 = await world();
    await claimAndReserve(w2);
    const c2 = call({ status: 'failed', code: 'transport_error', ...held() }, { id: w2.runId });
    await closeHandler(c2.req, c2.res, w2.extDeps);
    expect(c2.res._json).toEqual({ closed: true });
    expect(w2.run()).toMatchObject({ status: 'failed', uncertain_page_index: 0 });
  });
  it('a LEGACY run ignores the disposition (no lease, no trigger branch): plain pause', async () => {
    const w = await world();
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    const r = await pause(w, { pageDisposition: 'not_attempted' });
    expect(r._json).toEqual({ paused: true });
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: null, lease_generation: 0 });
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_stop_not_attempted');
    expect(extensionLeaseOwner(SESSION, INSTANCE)).toMatch(/^ext:/);
  });
});

describe('R3-8: a LEGACY run (generation 0) is driven only by a session bound to the run\'s own member', () => {
  const USER_B = 'user-b';
  const M2 = 'ACoAAAreviewThreeB01';
  const SESSION_B = { userId: USER_B, orgId: ORG, expiresAt: 9e12, hmacNonce: 'nb' };
  async function withUserB(w: W) {
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER_B }, 'extension', M2, { table: w.db.table });
    return { ...w.extDeps, auth: async () => ({ session: SESSION_B }) } as SalesNavExtensionDeps;
  }
  const pageBody = { pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 2, reader_version: 'snr-1',
    leads: [{ lead_key: 'keyB00001', full_name: 'Lead B', title: 'T', company_name: 'C' }] };

  it('the scenario exists: user A\'s run is legacy (no lease ever taken) and user B is an active session of the SAME company', async () => {
    const w = await world();
    await withUserB(w);
    expect(w.run()).toMatchObject({ lease_generation: 0, member_id: M1, organization_id: ORG });
  });
  it('user B: /next, /pages, /pause and /close are refused 403 and change NOTHING (no consume, no ingest, still running)', async () => {
    const w = await world();
    const depsB = await withUserB(w);
    const { pagesHandler } = await import('../../apiHandlers/salesNav/extensionRoutes');
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, depsB);
    expect(n.res._status).toBe(403);
    expect(n.res._json).toEqual({ error: 'RUN_NOT_OWNED_BY_SESSION_MEMBER' });
    const p = call({ ...pageBody, attestedMemberId: URN }, { id: w.runId });
    await pagesHandler(p.req, p.res, depsB);
    expect(p.res._json).toEqual({ error: 'RUN_NOT_OWNED_BY_SESSION_MEMBER' });
    const pa = call({ status: 'auth_expired', code: 'checkpoint' }, { id: w.runId });
    await pauseHandler(pa.req, pa.res, depsB);
    expect(pa.res._status).toBe(403);
    const c = call({ status: 'failed', code: 'transport_error' }, { id: w.runId });
    await closeHandler(c.req, c.res, depsB);
    expect(c.res._status).toBe(403);
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.run()).toMatchObject({ status: 'running', pages_read: 0 });
    expect(w.run().pending_page_index ?? null).toBeNull();
  });
  it('CONTROL: user A (bound to the run\'s member) drives and closes the same legacy run', async () => {
    const w = await world();
    await withUserB(w);
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(n.res._json).toMatchObject({ command: 'read', pageIndex: 0 });
    const c = call({ status: 'failed', code: 'transport_error' }, { id: w.runId });
    await closeHandler(c.req, c.res, w.extDeps);
    expect(c.res._json).toEqual({ closed: true });
    expect(w.run()).toMatchObject({ status: 'failed', status_code: 'transport_error' });
  });
  it('P0-5: a second user bound to the SAME member is NOT the run\'s user - refused 403, nothing reserved (control: user A above)', async () => {
    const w = await world();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'user-c' }, 'extension', M1, { table: w.db.table });
    const depsC = { ...w.extDeps, auth: async () => ({ session: { userId: 'user-c', orgId: ORG, expiresAt: 9e12, hmacNonce: 'nc' } }) } as SalesNavExtensionDeps;
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, depsC);
    expect(n.res._status).toBe(403);
    expect(n.res._json).toEqual({ error: 'RUN_NOT_OWNED_BY_SESSION_USER' });
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.run().pending_page_index ?? null).toBeNull();
    // control: the run's own user drives it
    const a = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(a.req, a.res, w.extDeps);
    expect(a.res._json).toMatchObject({ command: 'read' });
  });
  it('P0-5: a legacy run with NO recorded user is driven by nobody (RUN_OWNER_UNKNOWN), even the member\'s binder', async () => {
    const w = await world();
    (w.run() as Record<string, unknown>).initiated_by = null;
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(n.res._status).toBe(403);
    expect(n.res._json).toEqual({ error: 'RUN_OWNER_UNKNOWN' });
    expect(w.quota).not.toHaveBeenCalled();
  });
});

describe('R3-9: a never-started queued run closed by the stale window says it NEVER STARTED (status vocabulary unchanged)', () => {
  const LIST_B = 'https://www.linkedin.com/sales/lists/people/4713';
  const late = new Date(T0.getTime() + 10 * 60_000);
  async function staleClosedQueued() {
    const { selectRunEngine } = await import('../../services/salesNav/runLease');
    const db = fakeDb();
    const rpc = leaseRpc(db, null, () => T0);
    await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
    const q = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: () => T0 });
    if (!('runId' in q)) throw new Error('no queued run');
    // the Control Plane found no eligible engine: the run waits for the customer (engine NULL)
    expect(await selectRunEngine(ctx, q.runId, { engine: null, reason: 'customer_intervention_required', detail: 'no_live_session' }, { rpc: rpc as never }))
      .toMatchObject({ outcome: 'recorded' });
    // a new start for the member after the stale window closes it (S4-9)
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST_B }, { table: db.table, now: () => late })).toMatchObject({ canonicalUrl: LIST_B });
    const row = db.t.salesnav_extraction_runs.find((r) => r.id === q.runId)!;
    return { db, row };
  }
  it('the scenario exists: the queued run is closed unknown/run_stale - which the page showed as "Stalled"', async () => {
    const { row } = await staleClosedQueued();
    expect(row).toMatchObject({ status: 'unknown', status_code: 'run_stale', pages_read: 0 });
    expect(runMessage({ status: 'unknown', code: 'run_stale' })).toMatch(/Stalled/);
  });
  it('the view reports neverStarted: true and the message says it never started (status/code unchanged)', async () => {
    const { row } = await staleClosedQueued();
    const view = toRunStatusView(row as never, late);
    expect(view).toMatchObject({ status: 'unknown', code: 'run_stale', neverStarted: true, reconciliationRequired: false });
    expect(runMessage(view)).toMatch(/^Not started/);
    expect(runMessage(view)).not.toMatch(/Stalled/);
  });
  it('CONTROL: a run that STARTED (running, legacy, may have reserved) and went stale is not claimed as never started', async () => {
    const w = await world();
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);                   // page 0 reserved (cap consumed)
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST_B }, { table: w.db.table, now: () => late })).toMatchObject({ canonicalUrl: LIST_B });
    const row = w.db.t.salesnav_extraction_runs.find((r) => r.id === w.runId)!;
    expect(row).toMatchObject({ status: 'unknown', status_code: 'run_stale' });
    const view = toRunStatusView(row as never, late);
    expect(view.neverStarted).toBe(false);
    expect(runMessage(view)).toMatch(/Stalled/);
  });
  it('CONTROL: an open queued run is never started; a run that read a page is not', () => {
    const base = { pending_page_index: null, uncertain_page_index: null, engine_selection_reason: null };
    expect(isNeverStartedRun({ ...base, status: 'queued', pages_read: 0 } as never)).toBe(true);
    expect(isNeverStartedRun({ ...base, status: 'unknown', pages_read: 1, engine_selection_reason: 'customer_intervention_required' } as never)).toBe(false);
    expect(isNeverStartedRun({ ...base, status: 'unknown', pages_read: 0 } as never)).toBe(false);
  });
});

describe('G-FLOW D1/D2 (review of 8a0025835): the cool-down survives a not-attempted pause and a cancel', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { submitSalesNavExtraction } = require('../../services/automationControlPlane/salesNavEngineSelection');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { closeSalesNavRun } = require('../../services/salesNav/store');
  const submitDeps = (w: W, at: Date) => ({
    gate: async () => ({ allowed: true, reason: 'cleared' }), governance: (async (_c: unknown, _t: unknown, g: unknown) => g) as never,
    presence: { liveSessions: async () => [] }, entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined,
    store: { ...w.store, now: () => at },
  });
  const req = { v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, workflow: null, idempotencyKey: null,
    requestedPolicy: 'interactive', provider: 'linkedin_sales_navigator', url: 'https://www.linkedin.com/sales/lists/people/4713' } as never;
  const H = 3_600_000;

  it('D1: pause on checkpoint as NOT_ATTEMPTED records the signal; then cancel; then submit within 24 h -> refused member_cooldown (control: after 24 h -> a run)', async () => {
    const w = await world();
    w.db.t.companies.push({ id: ORG });
    await claimAndReserve(w);
    expect((await pause(w, { ...held(), pageDisposition: 'not_attempted' }))._json).toEqual({ paused: true, pageDisposition: 'not_attempted' });
    expect(w.db.t.audit_events).toEqual([expect.objectContaining({ action: 'salesnav_member.cooldown', resource_id: M1 })]);
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, w.store)).toBe('ok');
    expect(await submitSalesNavExtraction(req, submitDeps(w, new Date(T0.getTime() + 2 * H)))).toMatchObject({ outcome: 'refused', reason: 'member_cooldown' });
    expect(await submitSalesNavExtraction(req, submitDeps(w, new Date(T0.getTime() + 25 * H)))).not.toMatchObject({ reason: 'member_cooldown' });
  });
  it('D2: the signal insert FAILS at the pause; the CANCEL is then refused (signal_unrecorded) and the run keeps its stop; CONTROL: once the signal can be written, cancel succeeds', async () => {
    const w = await world();
    w.db.t.companies.push({ id: ORG });
    let auditDown = true;
    const table = (n: string) => (n === 'audit_events' && auditDown
      ? (() => { const q: any = { insert: async () => ({ error: { message: 'down' } }), select: () => q, eq: () => q, is: () => q, gte: () => q, order: () => q, limit: async () => ({ data: null, error: { message: 'down' } }) }; return q; })()
      : w.db.table(n));
    const store = { ...w.store, table };
    await claimAndReserve(w);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const p = call({ status: 'auth_expired', code: 'checkpoint', ...held() }, { id: w.runId });
    await pauseHandler(p.req, p.res, { ...w.extDeps, store });
    expect(p.res._json).toEqual({ paused: true });                                   // the PAUSE itself is never refused
    expect(w.db.t.audit_events).toEqual([]);
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, store)).toBe('signal_unrecorded');
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint' });
    auditDown = false;
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, store)).toBe('ok');
    expect(w.db.t.audit_events).toEqual([expect.objectContaining({ action: 'salesnav_member.cooldown', resource_id: M1 })]);
  });
  it('the cancel signal check is BOUNDED: a hanging audit read refuses the cancel (signal_unrecorded) within the bound; CONTROL above: a working store cancels', async () => {
    const w = await world();
    w.db.t.companies.push({ id: ORG });
    await claimAndReserve(w);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const hang = () => { const q: any = { select: () => q, eq: () => q, is: () => q, gte: () => q, order: () => q, limit: () => new Promise(() => undefined), insert: () => new Promise(() => undefined) }; return q; };
    const store = { ...w.store, table: (n: string) => (n === 'audit_events' ? hang() : w.db.table(n)) };
    // the pause uses the working store (its signal is recorded), then that signal is removed to simulate a lost write
    const p = call({ status: 'auth_expired', code: 'checkpoint', ...held() }, { id: w.runId });
    await pauseHandler(p.req, p.res, w.extDeps);
    w.db.t.audit_events.length = 0;                                                   // as if the pause's signal was lost
    const t0 = Date.now();
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, { ...store, cooldownTimeoutMs: 50 })).toBe('signal_unrecorded');
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint' });
  });
});
