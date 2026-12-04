/**
 * WORKER-DISPATCH 2.4-2.10 - the driver additions in salesNav/loop.ts driveRunUnderLease (Agent A owns ONLY that
 * function): governance before the claim, the engine's preparation under the lease before the first reservation,
 * a between-pages yield, pacing + a pre-navigation lease renew, and a read deadline. Every refusal is paired with the
 * control that shows the same drive proceeding when the cause is absent.
 * Store: the shared fake 073 store (applies its filters) + the 20270315000020 lease double; gate injected OPEN.
 */
import { driveRunUnderLease, EngineNotAttemptedError, type EngineReadPage } from '../../services/salesNav/loop';
import { selectRunEngine, workerLeaseOwner } from '../../services/salesNav/runLease';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-wd-driver';
const USER = 'user-wd-driver';
const M1 = 'ACoAAAwdDriverMember1';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/6161';
const ctx = { organizationId: ORG, initiatedBy: USER };
const WORKER = workerLeaseOwner('worker-wd', 'bootwd0001')!;

async function world() {
  const db = fakeDb();
  let now = new Date('2026-11-29T12:00:00Z');
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  // integration: B's execution governance runs at /next and /pages too (gate AND TPIG); open both, as the gate was
  const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
  const loopDeps = { store, gate: OPEN_GATE, governance: OPEN_GATE, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  // THE Control Tower assignment: salesnav_run_select_engine(rpa, playwright_eligible)
  const sel = await selectRunEngine(ctx, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' }, store);
  if (sel.outcome !== 'selected') throw new Error(`not selected: ${sel.outcome}`);
  // the 073 column defaults the in-memory store leaves unset (the real row has them NULL)
  for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; }
  return { db, store, quota, rpc, ingest, loopDeps, runId: r.runId, run: () => db.t.salesnav_extraction_runs[0],
    advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
type W = Awaited<ReturnType<typeof world>>;
const okPage: EngineReadPage = async (cmd) => ({
  finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: false, listTotal: 1,
  leads: [{ lead_key: 'ACwAAAwdDriverLead0000000001', full_name: 'Lead One' }], readerVersion: 'snr-1',
});
const drive = (w: W, extra: Record<string, unknown> = {}) =>
  driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: okPage, readerVersion: 'snr-1', ...extra }, w.loopDeps);

describe('governance BEFORE the claim (register B #4)', () => {
  it.each(['closed', 'unreadable'] as const)('%s -> no lease is taken, the run is untouched', async (decision) => {
    const w = await world();
    const before = { ...w.run() };
    const d = await drive(w, { governance: async () => ({ decision, reason: 'x' }) });
    expect(d).toMatchObject({ stoppedBy: `governance:${decision}`, pagesSubmitted: 0, released: false });
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_claim');
    expect(w.run()).toEqual(before);
  });
  it('a THROWING governance is unreadable (no lease)', async () => {
    const w = await world();
    const d = await drive(w, { governance: async () => { throw new Error('tpig down'); } });
    expect(d.stoppedBy).toBe('governance:unreadable');
    expect(w.rpc.calls).not.toContain('salesnav_run_lease_claim');
  });
  it('CONTROL: open -> claimed and the page is read', async () => {
    const w = await world();
    const d = await drive(w, { governance: async () => ({ decision: 'open' }) });
    expect(d).toMatchObject({ pagesSubmitted: 1, stoppedBy: 'stop:completed' });
    expect(w.rpc.calls).toContain('salesnav_run_lease_claim');
  });
});

describe('preparation under the lease, BEFORE the first reservation', () => {
  it('release -> lease given back, NOTHING reserved or consumed, run still running + rpa + unleased (dispatchable)', async () => {
    const w = await world();
    const d = await drive(w, { afterClaim: async () => ({ kind: 'release', reason: 'entitlement_unavailable' }) });
    expect(d).toMatchObject({ stoppedBy: 'release:entitlement_unavailable', preparation: 'entitlement_unavailable', released: true, pagesSubmitted: 0 });
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.run()).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, pending_page_index: null, uncertain_page_index: null });
  });
  it('a THROWING preparation is a release (prepare_failed), never a read', async () => {
    const w = await world();
    const read = jest.fn(okPage);
    const d = await drive(w, { readPage: read, afterClaim: async () => { throw new Error('boom'); } });
    expect(d.stoppedBy).toBe('release:prepare_failed');
    expect(read).not.toHaveBeenCalled();
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('stop auth_expired at claim -> paused auth_expired/logged_out (resumable), nothing uncertain, lease released', async () => {
    const w = await world();
    const d = await drive(w, { afterClaim: async () => ({ kind: 'stop', reason: 'session_no_session',
      stop: { engineStop: 'pause', status: 'auth_expired', code: 'logged_out', pageDisposition: 'not_attempted' } }) });
    expect(d).toMatchObject({ stoppedBy: 'pause:auth_expired', preparation: 'session_no_session', released: true });
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', uncertain_page_index: null, lease_owner: null, closed_at: null });
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('proceed supplies the reader, the OBSERVED member and the reader version; CONTROL vs a mismatching observed member', async () => {
    const w = await world();
    const read = jest.fn(okPage);
    const d = await drive(w, { readPage: undefined, attestedMemberId: undefined,
      afterClaim: async () => ({ kind: 'proceed', readPage: read, attestedMemberId: URN, readerVersion: 'snr-1' }) });
    expect(d).toMatchObject({ pagesSubmitted: 1, stoppedBy: 'stop:completed' });
    expect(read).toHaveBeenCalledTimes(1);
    const w2 = await world();
    const d2 = await drive(w2, { afterClaim: async () => ({ kind: 'proceed', attestedMemberId: 'urn:li:fsd_profile:ACoAAAsomeoneElse0001' }) });
    expect(d2.stoppedBy).toBe('stop:refused');
    expect(w2.run()).toMatchObject({ status: 'refused', status_code: 'member_mismatch' });
  });
  it('no reader at all after preparation -> release:reader_missing (nothing reserved)', async () => {
    const w = await world();
    const d = await drive(w, { readPage: undefined, afterClaim: async () => ({ kind: 'proceed' }) });
    expect(d.stoppedBy).toBe('release:reader_missing');
    expect(w.quota).not.toHaveBeenCalled();
  });
});

describe('yield between pages (WORKER-DISPATCH 2.9)', () => {
  it('shouldYield true -> stops BEFORE reserving, lease released, run dispatchable; CONTROL: false reads', async () => {
    const w = await world();
    const d = await drive(w, { shouldYield: () => true });
    expect(d).toMatchObject({ stoppedBy: 'yield', released: true, pagesSubmitted: 0 });
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.run()).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, pending_page_index: null });
    const d2 = await drive(w, { shouldYield: () => false });
    expect(d2).toMatchObject({ pagesSubmitted: 1, stoppedBy: 'stop:completed' });
  });
  it('yields AFTER a page: the next drive (a new holder, generation + 1) continues at the next page', async () => {
    const w = await world();
    const twoPages: EngineReadPage = async (cmd) => ({ ...(await okPage(cmd) as object), hasNextPage: true, listTotal: 50,
      leads: [{ lead_key: `ACwAAAwdDriverLead00000000${cmd.pageIndex}a`, full_name: 'L' }] } as never);
    let n = 0;
    const d1 = await drive(w, { readPage: twoPages, shouldYield: () => n++ >= 1 });
    expect(d1).toMatchObject({ stoppedBy: 'yield', pagesSubmitted: 1, released: true });
    expect(w.run().next_page_index).toBe(1);
    const g1 = Number(w.run().lease_generation);
    const d2 = await drive(w, { readPage: twoPages, maxPages: 1 });
    expect(d2.pagesSubmitted).toBe(1);
    expect(Number(w.run().lease_generation)).toBeGreaterThan(g1);
    expect(w.run().next_page_index).toBe(2);
  });
});

describe('pacing + the pre-navigation renew (WORKER-DISPATCH 2.6)', () => {
  it('the pace is waited after the read decision and before the page is opened', async () => {
    const w = await world();
    const order: string[] = [];
    const sleep = jest.fn(async (ms: number) => { order.push(`sleep:${ms}`); });
    const read: EngineReadPage = async (cmd) => { order.push('read'); return okPage(cmd); };
    await drive(w, { readPage: read, paceMs: 20_000, sleep });
    expect(order).toEqual(['sleep:20000', 'read']);
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(1);   // reservations (G C-1: /pages also reads the status)                 // reserved BEFORE the pace
  });
  it('the lease lapses during the pace -> pause paused_engine_unavailable/lease_unconfirmed NOT ATTEMPTED (resumable); CONTROL: a pace inside the TTL reads', async () => {
    const w = await world();
    const read = jest.fn(okPage);
    const d = await drive(w, { readPage: read, paceMs: 1, sleep: async () => { w.advance(200_000); } });
    expect(read).not.toHaveBeenCalled();
    // the lapsed holder cannot even pause (fenced): the page stays reserved for the SQL to decide (never re-read)
    expect(d.stoppedBy).toMatch(/^refusal:LEASE_|^pause:paused_engine_unavailable$/);
    const w2 = await world();
    const read2 = jest.fn(okPage);
    const d2 = await drive(w2, { readPage: read2, paceMs: 1, sleep: async () => { w2.advance(5_000); } });
    expect(read2).toHaveBeenCalledTimes(1);
    expect(d2.pagesSubmitted).toBe(1);
  });
  it('a renew that is refused (lease lost to another holder) never opens the page', async () => {
    const w = await world();
    const read = jest.fn(okPage);
    const d = await drive(w, { readPage: read, paceMs: 1, sleep: async () => {
      // another holder takes over: generation moves on (the SQL fence)
      w.run().lease_owner = 'wkr:other.bootother1.aaaaaaaaaaaa'; w.run().lease_generation = Number(w.run().lease_generation) + 1;
    } });
    expect(read).not.toHaveBeenCalled();
    expect(d.released).toBe(false);
    expect(d.stoppedBy).toMatch(/^refusal:LEASE_/);
  });
});

describe('read deadline (WORKER-DISPATCH 2.10)', () => {
  it('a read past the deadline is submitted UNKNOWN/page_unconfirmed (never re-read); CONTROL: a read inside it is ok', async () => {
    const w = await world();
    const slow: EngineReadPage = () => new Promise(() => { /* never settles */ });
    const d = await drive(w, { readPage: slow, readDeadlineMs: 20 });
    expect(d.stoppedBy).toBe('read_deadline');
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed' });
    expect(w.ingest).not.toHaveBeenCalled();
    const w2 = await world();
    const d2 = await drive(w2, { readDeadlineMs: 5_000 });
    expect(d2).toMatchObject({ pagesSubmitted: 1, stoppedBy: 'stop:completed' });
  });
  it('EngineNotAttemptedError inside the deadline is still the not-attempted pause (not unknown)', async () => {
    const w = await world();
    const d = await drive(w, { readPage: async () => { throw new EngineNotAttemptedError('engine_offline'); }, readDeadlineMs: 5_000 });
    expect(d.stoppedBy).toBe('pause:paused_engine_unavailable');
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: null });
  });
});
