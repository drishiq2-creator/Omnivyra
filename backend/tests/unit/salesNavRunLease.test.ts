/**
 * Workstream 4 - THE run lease with fencing, through the ONE loop (loop.ts) and the extension routes, over the shared
 * fake 073 store and the lease double (helpers/salesNavLeaseFake.ts, which follows the 20270315000020 SQL; the SQL
 * itself is proven in backend/tests/realschema/salesnav_run_lease.test.ts). Synthetic only: no LinkedIn, no network.
 *
 * Every behavioural assertion is paired with a CONTROL that shows the protection is what refuses (the same call with
 * the current lease succeeds), and the "lease removed" controls are the pre-change suites, which fail with
 * LEASE_REQUIRED against this code (recorded in the report).
 */
import { nextHandler, pagesHandler, leaseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import {
  decideNextPage, driveRunUnderLease, submitPage, type EngineReadPage,
} from '../../services/salesNav/loop';
import {
  claimRunLease, classifyRunPageCertainty, extensionLeaseOwner, handoffRunLease, mayHandOffAutomatically,
  reconcileRunPage, releaseRunLease, SALESNAV_RUN_LEASE_TTL_SECONDS, workerLeaseOwner,
} from '../../services/salesNav/runLease';
import { translateSalesNavLead } from '../../services/salesNav/ingestAdapter';
import { bindSalesNavMember, closeSalesNavRun, markPendingReservation, recordSalesNavPage, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAleaseTest00001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/777';
const T0 = new Date('2026-11-28T12:00:00Z');
/** One second past the lease TTL (review 2 S4-4 raised it from 60 s to 110 s): the lease has lapsed. */
const LAPSE = SALESNAV_RUN_LEASE_TTL_SECONDS + 1;
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
// review 2 S4-5: the owner is the verified session AND the claimant's instance id (sent as leaseInstance)
const INSTANCE = 'inst-lease-0001';
const EXT = extensionLeaseOwner(SESSION, INSTANCE) as string;
const WKR_A = workerLeaseOwner('worker-a', 'boot0001')!;
const WKR_A_RESTARTED = workerLeaseOwner('worker-a', 'boot0002')!;
const WKR_B = workerLeaseOwner('worker-b', 'boot0001')!;
const lead = (k: string) => ({ lead_key: k, full_name: `Lead ${k}`, title: 'Head of Data', company_name: 'Synthetic Co' });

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
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const loopDeps = { store, gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: loopDeps.gate, governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store,
    screen: screen as never, ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock,
  };
  return {
    db, quota, rpc, store, ingest, screen, loopDeps, extDeps, runId: r.runId,
    run: () => db.t.salesnav_extraction_runs[0],
    advance: (s: number) => { now = new Date(now.getTime() + s * 1000); },
  };
}
type W = Awaited<ReturnType<typeof world>>;

const pageBody = (over: Record<string, unknown> = {}) => ({
  pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, readerVersion: 'snr-1',
  leads: [lead('keyL00001'), lead('keyL00002')], ...over,
});
const synthReader = (pages: number): EngineReadPage => async (cmd) => ({
  finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: cmd.pageIndex + 1 < pages, listTotal: pages * 2, readerVersion: 'snr-1',
  leads: [lead(`keyP${cmd.pageIndex}0001`), lead(`keyP${cmd.pageIndex}0002`)],
});
async function extensionNext(w: W, gen: unknown) {
  const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INSTANCE }, { id: w.runId });
  await nextHandler(n.req, n.res, w.extDeps);
  return n.res;
}
async function extensionPage(w: W, gen: unknown, over: Record<string, unknown> = {}) {
  const b = pageBody(over);
  const p = call({ ...b, reader_version: b.readerVersion, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INSTANCE }, { id: w.runId });
  await pagesHandler(p.req, p.res, w.extDeps);
  return p.res;
}
async function extensionLease(w: W, action: string, gen?: number) {
  const l = call({ action, leaseGeneration: gen, leaseInstance: INSTANCE }, { id: w.runId });
  await leaseHandler(l.req, l.res, w.extDeps);
  return l.res;
}

describe('fencing-token rejection on reserve (/next) and submit (/pages)', () => {
  it('no lease / a stale generation -> 409, NOTHING consumed or ingested; control: the current generation reads and ingests', async () => {
    const w = await world();
    expect((await extensionLease(w, 'claim'))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    const none = await extensionNext(w, undefined);
    expect(none._status).toBe(409);
    expect(none._json.error).toBe('LEASE_REQUIRED');
    const stale = await extensionNext(w, 7);
    expect(stale._json).toMatchObject({ error: 'LEASE_FENCED', reason: 'lease_lost' });
    expect(w.quota).not.toHaveBeenCalled();
    const ok = await extensionNext(w, 1);
    expect(ok._json.command).toBe('read');
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(1);   // reservations (G C-1: /pages also reads the status)
    const stalePage = await extensionPage(w, 2);
    expect(stalePage._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.ingest).not.toHaveBeenCalled();
    const page = await extensionPage(w, 1);
    expect(page._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
  it('the owner is the SESSION\'s, never the body\'s: another session presenting the right generation is fenced', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    const other = { ...w.extDeps, auth: async () => ({ session: { ...SESSION, hmacNonce: 'other-tab' } }) };
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE, owner: EXT }, { id: w.runId });
    await nextHandler(n.req, n.res, other);
    expect(n.res._json).toMatchObject({ error: 'LEASE_FENCED', reason: 'lease_lost' });
    expect(w.quota).not.toHaveBeenCalled();
    // control: the holding session
    expect((await extensionNext(w, 1))._json.command).toBe('read');
  });
  it('a refused /lease claim never hands out the generation', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    const other = { ...w.extDeps, auth: async () => ({ session: { ...SESSION, hmacNonce: 'other-tab' } }) };
    const l = call({ action: 'claim', leaseInstance: INSTANCE }, { id: w.runId });
    await leaseHandler(l.req, l.res, other);
    expect(l.res._status).toBe(409);
    expect(l.res._json).toEqual({ error: 'LEASE_REFUSED', outcome: 'held_by_other' });
  });
});

describe('both engines compete for ONE run', () => {
  it('the extension holds it: the worker cannot claim (engine_not_selected), cannot hand off a live lease (held_by_other); nothing is consumed', async () => {
    const w = await world();
    await claimRunLease(ctx, w.runId, { engine: 'extension', owner: EXT }, w.store);
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: synthReader(3), readerVersion: 'snr-1' }, w.loopDeps);
    expect(d).toEqual({ stoppedBy: 'lease:engine_not_selected', pagesSubmitted: 0, released: false });
    expect(await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: WKR_A }, w.store))
      .toMatchObject({ outcome: 'held_by_other' });
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.run()).toMatchObject({ active_route: 'extension', lease_owner: EXT, lease_generation: 1 });
  });
  it('control: after the extension RELEASES (no page outstanding) a handoff moves the run and the worker drives it to the end', async () => {
    const w = await world();
    await claimRunLease(ctx, w.runId, { engine: 'extension', owner: EXT }, w.store);
    expect((await extensionLease(w, 'release', 1))._json).toMatchObject({ outcome: 'released' });
    expect(await handoffRunLease(ctx, w.runId, { expectedGeneration: 2, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store))
      .toMatchObject({ outcome: 'handed_off', generation: 3 });
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: synthReader(3), readerVersion: 'snr-1' }, w.loopDeps);
    expect(d).toEqual({ stoppedBy: 'stop:completed', pagesSubmitted: 3, released: true });
    // the extension, still believing it holds the run, is refused: the run is held by the other engine
    expect((await extensionNext(w, 1))._json).toMatchObject({ error: 'RUN_NOT_HELD_BY_ROUTE', heldBy: 'rpa' });
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(3);   // reservations (G C-1: /pages also reads the status)
  });
});

describe('concurrent worker replicas', () => {
  it('two replicas drive the same rpa run at once: exactly one claims and reads; the other stops at the lease', async () => {
    const w = await world();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    const reads: string[] = [];
    const reader = (who: string): EngineReadPage => async (cmd) => { reads.push(who); return synthReader(2)(cmd); };
    const [a, b] = await Promise.all([
      driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: reader('A'), readerVersion: 'snr-1' }, w.loopDeps),
      driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_B, attestedMemberId: URN, readPage: reader('B'), readerVersion: 'snr-1' }, w.loopDeps),
    ]);
    const outcomes = [a.stoppedBy, b.stoppedBy].sort();
    expect(outcomes).toEqual(['lease:held_by_other', 'stop:completed']);
    expect(new Set(reads).size).toBe(1);
    expect(w.ingest).toHaveBeenCalledTimes(2);           // two pages, read once each
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(2);   // reservations (G C-1: /pages also reads the status)
  });
});

describe('extension disconnect and lease expiry', () => {
  it('disconnect WITH a page reserved: the expired lease does not prove the page unread -> unknown/response_lost, NOT reassigned', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    expect((await extensionNext(w, 1))._json.command).toBe('read');     // reserved, then the browser went away
    w.advance(LAPSE);
    expect(classifyRunPageCertainty(w.run() as never, T0.getTime() + LAPSE * 1000)).toBe('outcome_unknown');
    expect(mayHandOffAutomatically(w.run() as never, T0.getTime() + LAPSE * 1000)).toBe(false);
    expect(await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: WKR_A }, w.store))
      .toMatchObject({ outcome: 'reconciliation_required' });
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, active_route: 'extension', lease_owner: null });
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: synthReader(1), readerVersion: 'snr-1' }, w.loopDeps);
    expect(d.stoppedBy).toBe('lease:run_not_running');
    // the extension's LATE page is not ingested
    expect((await extensionPage(w, 1))._json).toMatchObject({ error: 'RUN_NOT_RUNNING' });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('only an explicit reconciliation (actor + confirmed_not_sent) reopens it; outcome_unknown keeps it', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    await extensionNext(w, 1);
    w.advance(LAPSE);
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: WKR_A }, w.store);
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'admin-1', pageIndex: 0, resolution: 'outcome_unknown' }, w.store)).toMatchObject({ outcome: 'kept_unknown' });
    expect(w.run().status).toBe('unknown');
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'admin-1', pageIndex: 0, resolution: 'confirmed_not_sent' }, w.store)).toMatchObject({ outcome: 'reopened', generation: 3 });
    // QA I-1 (owner rule D3): reopened PAUSED - nothing reads it until the customer resumes it
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', next_page_index: 0, lease_owner: null });
  });
  it('control: disconnect with NO page reserved -> handed off atomically and the worker continues from the SAME position', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    expect((await extensionNext(w, 1))._json.command).toBe('read');
    expect((await extensionPage(w, 1))._status).toBe(200);             // page 0 recorded; nothing outstanding
    w.advance(LAPSE);
    expect(mayHandOffAutomatically(w.run() as never, T0.getTime() + LAPSE * 1000)).toBe(true);
    expect(await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store))
      .toMatchObject({ outcome: 'handed_off', generation: 2 });
    const pagesSeen: number[] = [];
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readerVersion: 'snr-1',
      readPage: async (cmd) => { pagesSeen.push(cmd.pageIndex); return synthReader(2)(cmd); } }, w.loopDeps);
    expect(pagesSeen).toEqual([1]);
    expect(d.stoppedBy).toBe('stop:completed');
  });
  it('an engine whose lease lapsed STOPS (renew fails) and does not release a lease that is no longer its own', async () => {
    const w = await world();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    let reads = 0;
    const slow: EngineReadPage = async (cmd) => { reads += 1; w.advance(LAPSE); return synthReader(5)(cmd); };
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: slow, readerVersion: 'snr-1' }, w.loopDeps);
    expect(d).toEqual({ stoppedBy: 'refusal:LEASE_FENCED', pagesSubmitted: 0, released: false });
    expect(reads).toBe(1);                                  // no second page after losing ownership
    expect(w.ingest).not.toHaveBeenCalled();
    // control: the same read inside the lease is accepted
    const w2 = await world();
    await handoffRunLease(ctx, w2.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w2.store);
    const quick: EngineReadPage = async (cmd) => { w2.advance(20); return synthReader(1)(cmd); };
    expect((await driveRunUnderLease(ctx, w2.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readPage: quick, readerVersion: 'snr-1' }, w2.loopDeps)).pagesSubmitted).toBe(1);
  });
});

describe('worker restart', () => {
  it('a restarted worker is a NEW holder: refused while the old lease lives; after expiry with a page outstanding the run goes unknown', async () => {
    const w = await world();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A }, w.store);
    expect(await decideNextPage(ctx, w.runId, { route: 'rpa', attestedMemberId: URN, lease: { owner: WKR_A, generation: 2 } }, w.loopDeps)).toMatchObject({ kind: 'read' });
    // crash before submitting; the process restarts with a new boot nonce
    expect(await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A_RESTARTED }, w.store)).toMatchObject({ outcome: 'held_by_other' });
    w.advance(LAPSE);
    expect(await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A_RESTARTED }, w.store)).toMatchObject({ outcome: 'reconciliation_required' });
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  });
  it('control: crash AFTER the page was recorded -> the restarted worker claims (generation + 1) and the pre-crash process is fenced', async () => {
    const w = await world();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A }, w.store);
    const old = { owner: WKR_A, generation: 2 };
    await decideNextPage(ctx, w.runId, { route: 'rpa', attestedMemberId: URN, lease: old }, w.loopDeps);
    expect(await submitPage(ctx, w.runId, { ...pageBody(), route: 'rpa', attestedMemberId: URN, lease: old }, w.loopDeps)).toMatchObject({ kind: 'ok' });
    w.advance(LAPSE);
    expect(await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: WKR_A_RESTARTED }, w.store)).toMatchObject({ outcome: 'claimed', generation: 3 });
    // the zombie pre-crash process tries to continue
    expect(await decideNextPage(ctx, w.runId, { route: 'rpa', attestedMemberId: URN, lease: old }, w.loopDeps)).toMatchObject({ kind: 'refusal', error: 'LEASE_FENCED' });
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(1);   // reservations (G C-1: /pages also reads the status)
  });
});

describe('duplicate page / batch submission is a no-op (existing per-page idempotency)', () => {
  it('the same page submitted twice: the second answers page_already_recorded (R3-2 / W2) and ingests nothing', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    await extensionNext(w, 1);
    expect((await extensionPage(w, 1))._status).toBe(200);
    const again = await extensionPage(w, 1);
    expect(again._status).toBe(200);
    expect(again._json).toMatchObject({ recorded: false, reason: 'page_already_recorded', pageIndex: 0 });
    expect(w.ingest).toHaveBeenCalledTimes(1);
    expect(w.run()).toMatchObject({ pages_read: 1, next_page_index: 1, leads_read: 2 });
  });
  it('R3-2 (W2): a duplicate /next by the SAME live holder answers resubmit - never a second read command, no second consume', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    const first = await extensionNext(w, 1);
    expect(first._json).toMatchObject({ command: 'read', pageIndex: 0 });
    const again = await extensionNext(w, 1);
    expect(again._status).toBe(200);
    expect(again._json).toEqual({ command: 'resubmit', pageIndex: 0 });
    expect(again._json.envelope).toBeUndefined();
    expect(w.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(1);   // reservations (G C-1: /pages also reads the status)
    expect(w.run()).toMatchObject({ pending_page_index: 0, next_page_index: 0 });
    // the client re-POSTs the outcome it holds: recorded ONCE; a further resubmission is page_already_recorded
    expect((await extensionPage(w, 1))._status).toBe(200);
    expect((await extensionPage(w, 1))._json).toMatchObject({ reason: 'page_already_recorded' });
    expect(w.ingest).toHaveBeenCalledTimes(1);
    expect(w.run()).toMatchObject({ pages_read: 1, next_page_index: 1, pending_page_index: null });
    // CONTROL: the next page (nothing reserved) is a normal read
    expect((await extensionNext(w, 1))._json).toMatchObject({ command: 'read', pageIndex: 1 });
  });
  it('R3-2 CONTROL: another claimant never gets the resubmit (held_by_other / fenced), and a LEGACY run keeps the idempotent re-issue', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    await extensionNext(w, 1);
    const other = { owner: extensionLeaseOwner(SESSION, 'inst-other-0002') as string, generation: 1 };
    expect(await decideNextPage(ctx, w.runId, { route: 'extension', attestedMemberId: URN, lease: other }, w.loopDeps))
      .toMatchObject({ kind: 'refusal', error: 'LEASE_FENCED' });
    const legacy = await world();
    const d1 = await decideNextPage(ctx, legacy.runId, { route: 'extension', attestedMemberId: URN }, legacy.loopDeps);
    const d2 = await decideNextPage(ctx, legacy.runId, { route: 'extension', attestedMemberId: URN }, legacy.loopDeps);
    expect(d1).toMatchObject({ kind: 'read', pageIndex: 0 });
    expect(d2).toMatchObject({ kind: 'read', pageIndex: 0 });
    expect(legacy.quota.mock.calls.filter((c: unknown[]) => c[0] === 'salesnav_allowance_reserve')).toHaveLength(1);   // reservations (G C-1: /pages also reads the status)
  });
  it('R3-2: an ingest-then-record failure is resubmitted (never re-read) and recorded once', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    await extensionNext(w, 1);
    // the page record (the update that advances the position) fails once AFTER the leads were ingested
    let failRecord = true;
    const table = w.store.table;
    const failing = (name: string) => {
      const t = table(name);
      if (name !== 'salesnav_extraction_runs') return t;
      return new Proxy(t, { get(target: any, prop: string) {
        if (prop === 'update') {
          return (patch: Record<string, unknown>, opts?: unknown) => {
            if (failRecord && 'pages_read' in patch) {
              failRecord = false;
              const q: any = { eq: () => q, in: () => q, is: () => q, gt: () => q, lt: () => q,
                then: (ok: any, ko: any) => Promise.resolve({ data: null, error: { message: 'injected' }, status: 500, count: null }).then(ok, ko) };
              return q;
            }
            return target.update(patch, opts);
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      } });
    };
    const deps = { ...w.extDeps, store: { ...w.store, table: failing } };
    const p = call({ ...pageBody(), reader_version: 'snr-1', attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await pagesHandler(p.req, p.res, deps);
    expect(p.res._json).toMatchObject({ error: 'PAGE_NOT_RECORDED', reason: 'store_unreadable' });
    expect(w.ingest).toHaveBeenCalledTimes(1);
    expect(w.run()).toMatchObject({ pending_page_index: 0, next_page_index: 0, pages_read: 0 });
    // the holder asks again: resubmit, not a read
    expect((await extensionNext(w, 1))._json).toEqual({ command: 'resubmit', pageIndex: 0 });
    expect((await extensionPage(w, 1))._status).toBe(200);
    expect(w.run()).toMatchObject({ pages_read: 1, next_page_index: 1, pending_page_index: null });
    // the second ingest call is a PI no-op for identical records (realschema salesnav_page_end_to_end proves it)
    expect(w.ingest).toHaveBeenCalledTimes(2);
  });
  it('the same BATCH submitted concurrently: recorded ONCE, ingested ONCE (review 4 F-4 single flight); the loser is PAGE_SUBMIT_IN_PROGRESS (503: unconfirmed) and the run keeps RUNNING', async () => {
    const w = await world();
    await extensionLease(w, 'claim');
    await extensionNext(w, 1);
    const [a, b] = await Promise.all([extensionPage(w, 1), extensionPage(w, 1)]);
    const statuses = [a._status, b._status].sort();
    expect(statuses).toEqual([200, 503]);
    const loser = a._status === 503 ? a._json : b._json;
    expect(loser.error).toBe('PAGE_SUBMIT_IN_PROGRESS');
    expect(w.run()).toMatchObject({ status: 'running', status_code: null, pages_read: 1, next_page_index: 1, leads_read: 2, created_count: 2 });
    // review 4 F-4: both raced past the reservation check; only the claim's winner reached ingest
    expect(w.ingest).toHaveBeenCalledTimes(1);
    // the loser's client resubmits later: the page is recorded meanwhile -> page_already_recorded, nothing ingested
    expect((await extensionPage(w, 1))._json).toMatchObject({ recorded: false, reason: 'page_already_recorded' });
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
});

describe('the store WRITES carry the fence (a renew that passed does not cover a handoff that lands before the write)', () => {
  it('markPendingReservation / recordSalesNavPage / an engine close with a superseded generation change NO row; control: the holder writes', async () => {
    const w = await world();
    await claimRunLease(ctx, w.runId, { engine: 'extension', owner: EXT }, w.store);
    const stale = { owner: EXT, generation: 1 };
    // the lease moves on (release + re-claim by the same session = generation 3) between a renew and the write
    await releaseRunLease(ctx, w.runId, stale, w.store);
    await claimRunLease(ctx, w.runId, { engine: 'extension', owner: EXT }, w.store);
    const current = { owner: EXT, generation: 3 };
    expect(await markPendingReservation(ctx, { runId: w.runId, pageIndex: 0, granted: 25, totalUnreliable: false, fence: stale }, w.store)).toBe('not_in_expected_state');
    expect(w.run().pending_page_index ?? null).toBeNull();
    expect(await markPendingReservation(ctx, { runId: w.runId, pageIndex: 0, granted: 25, totalUnreliable: false, fence: current }, w.store)).toBe('ok');
    const rec = (fence: typeof stale) => recordSalesNavPage(ctx, { runId: w.runId, pageIndex: 0, outcome: 'ok', hasNextPage: true, listTotal: 60, leadKeys: ['k1'], fence }, w.store);
    expect(await rec(stale)).toEqual({ recorded: false, reason: 'not_in_expected_state' });
    expect(w.run().next_page_index).toBe(0);
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'failed', code: 'transport_error', fence: stale }, w.store)).toBe('not_in_expected_state');
    expect(w.run().status).toBe('running');
    expect(await rec(current)).toEqual({ recorded: true, closed: null });
  });
  it('a reservation without any fence is refused outright', async () => {
    const w = await world();
    expect(await markPendingReservation(ctx, { runId: w.runId, pageIndex: 0, granted: 25, totalUnreliable: false } as never, w.store)).toBe('not_in_expected_state');
  });
});

describe('a page recorded meanwhile is a duplicate, not a position mismatch (store.recordSalesNavPage)', () => {
  it('recording page 0 again after it was recorded -> page_already_recorded, run still running (base: closed unknown/page_position_mismatch)', async () => {
    const w = await world();
    const rec = () => recordSalesNavPage(ctx, { runId: w.runId, pageIndex: 0, outcome: 'ok', hasNextPage: true, listTotal: 60, leadKeys: ['k1', 'k2'] }, w.store);
    expect(await rec()).toEqual({ recorded: true, closed: null });
    expect(await rec()).toEqual({ recorded: false, reason: 'page_already_recorded' });
    expect(w.run()).toMatchObject({ status: 'running', next_page_index: 1, pages_read: 1 });
    // control: a page AHEAD of the position still ends the run unknown/page_position_mismatch
    expect(await recordSalesNavPage(ctx, { runId: w.runId, pageIndex: 5, outcome: 'ok', hasNextPage: true, listTotal: 60, leadKeys: ['k9'] }, w.store))
      .toEqual({ recorded: true, closed: { status: 'unknown', code: 'page_position_mismatch' } });
  });
});

describe('tenant isolation', () => {
  it('another company can neither claim the lease nor drive the run', async () => {
    const w = await world();
    const other = { organizationId: 'org-b', initiatedBy: 'user-b' };
    expect(await claimRunLease(other, w.runId, { engine: 'extension', owner: EXT }, w.store)).toMatchObject({ outcome: 'run_not_found' });
    expect(await decideNextPage(other, w.runId, { route: 'extension', attestedMemberId: URN, lease: { owner: EXT, generation: 1 } }, w.loopDeps))
      .toMatchObject({ kind: 'refusal', http: 404 });
    // control: the owning company
    expect(await claimRunLease(ctx, w.runId, { engine: 'extension', owner: EXT }, w.store)).toMatchObject({ outcome: 'claimed' });
  });
});

describe('both engines produce the same PI ingest for the same page', () => {
  it('extension and Playwright hand identical records to ingestLeadBatch (only capture_transport, the provenance, differs)', async () => {
    const viaExt = await world();
    await extensionLease(viaExt, 'claim');
    await extensionNext(viaExt, 1);
    await extensionPage(viaExt, 1);
    const viaRpa = await world();
    await handoffRunLease(ctx, viaRpa.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, viaRpa.store);
    await driveRunUnderLease(ctx, viaRpa.runId, { engine: 'rpa', owner: WKR_A, attestedMemberId: URN, readerVersion: 'snr-1', maxPages: 1,
      readPage: async () => ({ finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, readerVersion: 'snr-1', leads: pageBody().leads }) }, viaRpa.loopDeps);
    const a = viaExt.ingest.mock.calls[0][0] as any;
    const b = viaRpa.ingest.mock.calls[0][0] as any;
    expect(a.records.map((r: any) => r.capture_transport)).toEqual(['extension', 'extension']);
    expect(b.records.map((r: any) => r.capture_transport)).toEqual(['rpa', 'rpa']);
    const strip = (x: any) => ({ ...x, ingestionRunId: 'run', records: x.records.map(({ capture_transport: _c, ...rest }: any) => rest) });
    expect(strip(b)).toEqual(strip(a));
    // the canonical identity PI derives is identical
    expect(b.records.map((r: any) => translateSalesNavLead(r, ORG).normalized)).toEqual(a.records.map((r: any) => translateSalesNavLead(r, ORG).normalized));
  });
});
