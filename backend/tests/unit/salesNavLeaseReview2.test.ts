/**
 * Review 2 of the Sales Navigator run lease / Control Plane (2026-11-28): one describe per finding (S4-n), each
 * against the REAL loop / store / routes over the shared fake 073 store (salesNavFakeDb, whose filters apply) and the
 * lease double (salesNavLeaseFake, which follows the 20270315000020 SQL; the SQL itself is proven on the real schema
 * in backend/tests/realschema/salesnav_run_lease.test.ts). Synthetic only: no LinkedIn, no network.
 * Every refusal is paired with a CONTROL (the same call that is allowed).
 */
import {
  leaseHandler, nextHandler, pagesHandler, type SalesNavExtensionDeps,
} from '../../apiHandlers/salesNav/extensionRoutes';
import { decideNextPage, driveRunUnderLease, submitPage, type EngineReadPage } from '../../services/salesNav/loop';
import {
  claimRunLease, extensionLeaseOwner, handoffRunLease, SALESNAV_READER_MAX_PAGE_SECONDS, SALESNAV_RUN_LEASE_TTL_SECONDS,
  workerLeaseOwner,
} from '../../services/salesNav/runLease';
import { SALESNAV_RUN_STALE_SECONDS } from '../../services/salesNav/contract';
import {
  bindSalesNavMember, LEGACY_UNLEASED, markPendingReservation, startSalesNavRun,
} from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAreviewTwo00001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/4711';
const T0 = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-aaaa0001';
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

/** Today's extension build: no leaseGeneration, no leaseInstance (C:/omnivyra-extension li15Worker.js /next + /pages). */
async function legacyNext(w: W, deps = w.extDeps) {
  const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
  await nextHandler(n.req, n.res, deps);
  return n.res;
}
async function legacyPage(w: W, over: Record<string, unknown> = {}) {
  const p = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, reader_version: 'snr-1',
    leads: [lead('keyR00001'), lead('keyR00002')], attestedMemberId: URN, ...over }, { id: w.runId });
  await pagesHandler(p.req, p.res, w.extDeps);
  return p.res;
}
async function lease(w: W, action: string, extra: Record<string, unknown> = {}, deps = w.extDeps) {
  const l = call({ action, leaseInstance: INSTANCE, ...extra }, { id: w.runId });
  await leaseHandler(l.req, l.res, deps);
  return l.res;
}

describe('S4-1 rollout: lease enforcement is per run; legacy runs keep the pre-lease behaviour', () => {
  it('a LEGACY run (no lease ever taken) is read and ingested by a build that sends no lease - exactly as before', async () => {
    const w = await world();
    expect(w.run().lease_generation).toBe(0);
    const n = await legacyNext(w);
    expect(n._json).toMatchObject({ command: 'read', pageIndex: 0, maxLeads: 25 });
    expect(w.run()).toMatchObject({ pending_page_index: 0, pending_granted: 25 });
    const p = await legacyPage(w);
    expect(p._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
    expect(w.run()).toMatchObject({ next_page_index: 1, pages_read: 1, lease_generation: 0, lease_owner: null });
  });
  it('a LEASE-MANAGED run refuses a build that sends no lease (LEASE_REQUIRED), nothing consumed; control: the holder reads', async () => {
    const w = await world();
    expect((await lease(w, 'claim'))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    const n = await legacyNext(w);
    expect(n._status).toBe(409);
    expect(n._json.error).toBe('LEASE_REQUIRED');
    expect(w.quota).not.toHaveBeenCalled();
    const p = await legacyPage(w);
    expect(p._json.error).toBe('LEASE_REQUIRED');
    expect(w.ingest).not.toHaveBeenCalled();
    const held = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(held.req, held.res, w.extDeps);
    expect(held.res._json.command).toBe('read');
  });
  it('once lease-managed, NEVER legacy again: after the holder releases (no holder at all) a lease-less build is still refused', async () => {
    const w = await world();
    await lease(w, 'claim');
    expect((await lease(w, 'release', { leaseGeneration: 1 }))._json).toMatchObject({ outcome: 'released' });
    expect(w.run()).toMatchObject({ lease_owner: null, lease_generation: 2 });
    expect((await legacyNext(w))._json.error).toBe('LEASE_REQUIRED');
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('the race: a legacy writer that loaded the run BEFORE a first claim changes NO row after it (LEGACY_UNLEASED names generation 0)', async () => {
    const w = await world();
    await claimRunLease(ctx, w.runId, { engine: 'extension', owner: extensionLeaseOwner(SESSION) }, w.store);
    expect(await markPendingReservation(ctx, { runId: w.runId, pageIndex: 0, granted: 25, totalUnreliable: false, fence: LEGACY_UNLEASED }, w.store))
      .toBe('not_in_expected_state');
    expect(w.run().pending_page_index ?? null).toBeNull();
    // control: on a still-unleased run the same legacy write applies
    const w2 = await world();
    expect(await markPendingReservation(ctx, { runId: w2.runId, pageIndex: 0, granted: 25, totalUnreliable: false, fence: LEGACY_UNLEASED }, w2.store)).toBe('ok');
  });
  it('the in-process loop on a legacy run reserves and records without a lease (legacy mode is per run, not per caller)', async () => {
    const w = await world();
    expect(await decideNextPage(ctx, w.runId, { route: 'extension', attestedMemberId: URN }, w.loopDeps)).toMatchObject({ kind: 'read' });
    expect(await submitPage(ctx, w.runId, { route: 'extension', pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: false, listTotal: 2,
      leads: [lead('keyR00003')], readerVersion: 'snr-1', attestedMemberId: URN }, w.loopDeps)).toMatchObject({ kind: 'ok' });
    expect(w.run()).toMatchObject({ status: 'completed', lease_generation: 0 });
  });
});

describe('S4-6: an unfenced caller cannot close (or pause) a lease-managed run', () => {
  const other = (w: W): SalesNavExtensionDeps => ({ ...w.extDeps, auth: async () => ({ session: { ...SESSION, hmacNonce: 'other-tab' } }) });
  it('/next with a wrong attestedMemberId from a NON-holder: refused at the lease, the run keeps RUNNING; control: the holder\'s mismatch closes it', async () => {
    const w = await world();
    await lease(w, 'claim');
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: 'urn:li:fsd_profile:ACoAAAsomeoneElse001', leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(n.req, n.res, other(w));
    expect(n.res._status).toBe(409);
    expect(n.res._json.error).toBe('LEASE_FENCED');
    expect(w.run()).toMatchObject({ status: 'running', status_code: null });
    const stale = await decideNextPage(ctx, w.runId, { route: 'extension', attestedMemberId: 'nobody', lease: { owner: w.run().lease_owner, generation: 7 } }, w.loopDeps);
    expect(stale).toMatchObject({ kind: 'refusal', error: 'LEASE_FENCED' });
    expect(w.run().status).toBe('running');
    // control: the live holder attesting a different member ends the run (the contract's member_mismatch close)
    const mine = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: 'urn:li:fsd_profile:ACoAAAsomeoneElse001', leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(mine.req, mine.res, w.extDeps);
    expect(mine.res._json).toMatchObject({ command: 'stop', code: 'member_mismatch' });
    expect(w.run()).toMatchObject({ status: 'refused', status_code: 'member_mismatch' });
  });
  it('a route-reported close / pause from a NON-holder is refused; control: the holder closes; a legacy run keeps the pre-lease report', async () => {
    const { closeHandler, pauseHandler } = await import('../../apiHandlers/salesNav/extensionRoutes');
    const w = await world();
    await lease(w, 'claim');
    const c = call({ status: 'failed', code: 'transport_error', leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await closeHandler(c.req, c.res, other(w));
    expect(c.res._json.error).toBe('LEASE_FENCED');
    const pz = call({ status: 'auth_expired', code: 'checkpoint' }, { id: w.runId });
    await pauseHandler(pz.req, pz.res, w.extDeps);                 // no lease at all
    expect(pz.res._json.error).toBe('LEASE_REQUIRED');
    expect(w.run().status).toBe('running');
    const mine = call({ status: 'failed', code: 'transport_error', leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await closeHandler(mine.req, mine.res, w.extDeps);
    expect(mine.res._json).toEqual({ closed: true });
    expect(w.run()).toMatchObject({ status: 'failed', status_code: 'transport_error' });
    // legacy run: today's build reports without a lease and it applies, exactly as before
    const l = await world();
    const lc = call({ status: 'failed', code: 'transport_error' }, { id: l.runId });
    await closeHandler(lc.req, lc.res, l.extDeps);
    expect(lc.res._json).toEqual({ closed: true });
  });
});

describe('S4-5: the owner is the CLAIMANT (session + instance), so two loops of one session are two holders', () => {
  it('same session, another instance: refused while the first lease is live; control: the same instance re-claims in place', async () => {
    const w = await world();
    expect((await lease(w, 'claim'))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    const second = await lease(w, 'claim', { leaseInstance: 'inst-bbbb0002' });
    expect(second._status).toBe(409);
    expect(second._json).toEqual({ error: 'LEASE_REFUSED', outcome: 'held_by_other' });
    // and the second loop cannot drive the run with the first one's generation
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: 'inst-bbbb0002' }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(n.res._json).toMatchObject({ error: 'LEASE_FENCED', reason: 'lease_lost' });
    expect(w.quota).not.toHaveBeenCalled();
    expect((await lease(w, 'claim'))._json).toMatchObject({ outcome: 'already_held', leaseGeneration: 1 });
  });
  it('the instance id is required and shape-checked (400); nothing is claimed', async () => {
    const w = await world();
    for (const bad of [undefined, '', 'short', 'has space!', 'x'.repeat(65)]) {
      const l = call({ action: 'claim', ...(bad === undefined ? {} : { leaseInstance: bad }) }, { id: w.runId });
      await leaseHandler(l.req, l.res, w.extDeps);
      expect(l.res._status).toBe(400);
      expect(l.res._json).toEqual({ error: 'LEASE_INSTANCE_REQUIRED' });
    }
    expect(w.run()).toMatchObject({ lease_owner: null, lease_generation: 0 });
  });
  it('two drives in ONE worker process (same worker id + boot nonce): exactly one reads; control: two drives one after the other both work', async () => {
    const w = await world();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    const proc = workerLeaseOwner('worker-a', 'boot0001')!;
    const reads: string[] = [];
    const reader = (who: string): EngineReadPage => async (cmd) => {
      reads.push(who);
      return { finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: cmd.pageIndex < 1, listTotal: 4, readerVersion: 'snr-1',
        leads: [lead(`keyD${cmd.pageIndex}${who}01`), lead(`keyD${cmd.pageIndex}${who}02`)] };
    };
    const [a, b] = await Promise.all([
      driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: proc, attestedMemberId: URN, readPage: reader('A'), readerVersion: 'snr-1' }, w.loopDeps),
      driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: proc, attestedMemberId: URN, readPage: reader('B'), readerVersion: 'snr-1' }, w.loopDeps),
    ]);
    expect([a.stoppedBy, b.stoppedBy].sort()).toEqual(['lease:held_by_other', 'stop:completed']);
    expect(new Set(reads).size).toBe(1);
    expect(w.run().lease_owner ?? null).toBeNull();                       // the winner released
    expect(String(w.run().status)).toBe('completed');
  });
});

describe('S4-3: only a session whose user bound the run\'s own member may claim / renew / release its lease', () => {
  const USER_B = 'user-b';
  const asB = (w: W): SalesNavExtensionDeps => ({ ...w.extDeps, auth: async () => ({ session: { ...SESSION, userId: USER_B, hmacNonce: 'b' } }) });
  it('user B of the SAME company (another member bound) can neither claim nor renew user A\'s run; control: user A can', async () => {
    const w = await world();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER_B }, 'extension', 'ACoAAAreviewTwoB0001', { table: w.db.table });
    const claimB = await lease(w, 'claim', {}, asB(w));
    expect(claimB._status).toBe(403);
    expect(claimB._json).toEqual({ error: 'LEASE_REFUSED', outcome: 'run_not_owned_by_session_member' });
    expect(w.run()).toMatchObject({ lease_owner: null, lease_generation: 0 });
    // control: A claims; B still cannot renew (nor release) it, even presenting A's generation
    expect((await lease(w, 'claim'))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    const renewB = await lease(w, 'renew', { leaseGeneration: 1 }, asB(w));
    expect(renewB._status).toBe(403);
    const releaseB = await lease(w, 'release', { leaseGeneration: 1 }, asB(w));
    expect(releaseB._status).toBe(403);
    expect(w.run()).toMatchObject({ lease_generation: 1 });
    expect((await lease(w, 'renew', { leaseGeneration: 1 }))._json).toMatchObject({ outcome: 'renewed', leaseGeneration: 1 });
  });
  it('a user with NO member bound is refused too (never "unbound means allowed")', async () => {
    const w = await world();
    const r = await lease(w, 'claim', {}, asB(w));
    expect(r._status).toBe(403);
    expect(w.run().lease_generation).toBe(0);
  });
});

describe('P0-5: the lease is taken, kept or given back only by THE RUN\'S OWN USER (never another user bound to the same member)', () => {
  const USER_C = 'user-c';
  const asC = (w: W): SalesNavExtensionDeps => ({ ...w.extDeps, auth: async () => ({ session: { ...SESSION, userId: USER_C, hmacNonce: 'c' } }) });
  it('user C, bound to the SAME member as user A, cannot claim user A\'s run; control: user A claims it', async () => {
    const w = await world();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER_C }, 'extension', M1, { table: w.db.table });
    expect(w.run()).toMatchObject({ initiated_by: USER, member_id: M1 });          // the scenario: same member, other user
    const claimC = await lease(w, 'claim', {}, asC(w));
    expect(claimC._status).toBe(403);
    expect(claimC._json).toEqual({ error: 'LEASE_REFUSED', outcome: 'run_not_owned_by_session_user' });
    expect(w.run()).toMatchObject({ lease_owner: null, lease_generation: 0 });
    // control: the run's own user claims; user C can then neither renew nor release it
    expect((await lease(w, 'claim'))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    expect((await lease(w, 'renew', { leaseGeneration: 1 }, asC(w)))._status).toBe(403);
    expect((await lease(w, 'release', { leaseGeneration: 1 }, asC(w)))._status).toBe(403);
    expect(w.run()).toMatchObject({ lease_generation: 1 });
  });
  it('a run with NO recorded user (initiated_by null) is leased by nobody - run_owner_unknown (fail closed)', async () => {
    const w = await world();
    (w.run() as Record<string, unknown>).initiated_by = null;
    const r = await lease(w, 'claim');
    expect(r._status).toBe(403);
    expect(r._json).toEqual({ error: 'LEASE_REFUSED', outcome: 'run_owner_unknown' });
    expect(w.run()).toMatchObject({ lease_owner: null, lease_generation: 0 });
  });
});

describe('S4-4: the TTL covers a slow page, renewals are activity, a same-owner re-claim is a renew', () => {
  const held = (gen: number, over: Record<string, unknown> = {}) => ({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INSTANCE, ...over });
  it('the TTL is >= the reader’s longest page with >= 25% margin, and shorter than the stale window', () => {
    expect(SALESNAV_READER_MAX_PAGE_SECONDS).toBe(15 + 20 + 20 + 10 + 1 + 15);
    expect(SALESNAV_RUN_LEASE_TTL_SECONDS).toBeGreaterThanOrEqual(Math.ceil(SALESNAV_READER_MAX_PAGE_SECONDS * 1.25));
    expect(SALESNAV_RUN_LEASE_TTL_SECONDS).toBeLessThan(SALESNAV_RUN_STALE_SECONDS);
    expect(SALESNAV_RUN_LEASE_TTL_SECONDS).toBeLessThanOrEqual(300);   // the SQL bound
  });
  it('a page that takes the reader’s full worst case (81 s) between /next and /pages is still accepted', async () => {
    const w = await world();
    await lease(w, 'claim');
    const n = call(held(1), { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(n.res._json.command).toBe('read');
    w.advance(SALESNAV_READER_MAX_PAGE_SECONDS);
    const p = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, reader_version: 'snr-1',
      leads: [lead('keyS00001')], ...held(1) }, { id: w.runId });
    await pagesHandler(p.req, p.res, w.extDeps);
    expect(p.res._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
  it('/lease renew is ACTIVITY: a holder that keeps renewing is never stale-closed; control: an idle run is', async () => {
    const w = await world();
    await lease(w, 'claim');
    w.advance(100);
    expect((await lease(w, 'renew', { leaseGeneration: 1 }))._json).toMatchObject({ outcome: 'renewed' });
    expect(Date.parse(w.run().last_activity_at)).toBe(T0.getTime() + 100_000);
    w.advance(30);                                       // 130 s after the start, 30 s after the renew
    const other = await startSalesNavRun(ctx, { transport: 'extension', url: 'https://www.linkedin.com/sales/lists/people/4712' }, { table: w.db.table, now: () => new Date(T0.getTime() + 130_000) });
    expect(other).toEqual({ refused: 'run_already_open' });   // NOT stale-closed: the holder is live
    expect(w.run().status).toBe('running');
    // control: with no renewal for longer than the stale window the same start closes it unknown/run_stale
    const idle = await world();
    const late = new Date(T0.getTime() + (SALESNAV_RUN_STALE_SECONDS + 1) * 1000);
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: 'https://www.linkedin.com/sales/lists/people/4713' }, { table: idle.db.table, now: () => late }))
      .toMatchObject({ kind: 'lead_list' });
    expect(idle.run()).toMatchObject({ status: 'unknown', status_code: 'run_stale' });
  });
  it('a re-claim by the SAME owner with its lease live (even with its page reserved) is a renew: same generation, run still running', async () => {
    const w = await world();
    await lease(w, 'claim');
    const n = call(held(1), { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(w.run().pending_page_index).toBe(0);
    w.advance(50);
    const again = await lease(w, 'claim');
    expect(again._json).toMatchObject({ outcome: 'already_held', leaseGeneration: 1 });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0, uncertain_page_index: null, lease_generation: 1 });
    expect(Date.parse(w.run().last_activity_at)).toBe(T0.getTime() + 50_000);
    expect(Date.parse(w.run().lease_expires_at)).toBe(T0.getTime() + (50 + SALESNAV_RUN_LEASE_TTL_SECONDS) * 1000);
  });
});

describe('S4-2: a pause / close with a page reserved records the page as uncertain; resume waits for reconciliation', () => {
  const held = (over: Record<string, unknown> = {}) => ({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE, ...over });
  async function reservedThenPaused(w: W) {
    const { pauseHandler } = await import('../../apiHandlers/salesNav/extensionRoutes');
    await lease(w, 'claim');
    const n = call(held(), { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(w.run().pending_page_index).toBe(0);
    const p = call({ status: 'auth_expired', code: 'checkpoint', ...held() }, { id: w.runId });
    await pauseHandler(p.req, p.res, w.extDeps);              // LinkedIn showed a checkpoint mid-page
    expect(p.res._json).toEqual({ paused: true });
  }
  it('pause mid-page: uncertain_page_index = the page; resume is refused (reconciliation_required) - page N is NOT re-reserved', async () => {
    const { resumeSalesNavRun } = await import('../../services/salesNav/store');
    const w = await world();
    await reservedThenPaused(w);
    expect(w.run()).toMatchObject({ status: 'auth_expired', pending_page_index: null, uncertain_page_index: 0 });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: false, reason: 'reconciliation_required' });
    expect(w.run().status).toBe('auth_expired');
    expect(w.quota).toHaveBeenCalledTimes(1);                 // only the original reservation
  });
  it('reconcile confirmed_not_sent clears it (run stays paused, then resumes); outcome_unknown closes it unknown/response_lost', async () => {
    const { reconcileRunPage } = await import('../../services/salesNav/runLease');
    const { resumeSalesNavRun } = await import('../../services/salesNav/store');
    const w = await world();
    await reservedThenPaused(w);
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'admin-1', pageIndex: 0, resolution: 'confirmed_not_sent' }, w.store))
      .toMatchObject({ outcome: 'cleared', generation: 2 });
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: null, lease_owner: null });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
    const w2 = await world();
    await reservedThenPaused(w2);
    expect(await reconcileRunPage(ctx, w2.runId, { expectedGeneration: Number(w2.run().lease_generation), actor: 'admin-1', pageIndex: 0, resolution: 'outcome_unknown' }, w2.store))
      .toMatchObject({ outcome: 'closed_unknown' });
    expect(w2.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  });
  it('a user Cancel with a page reserved records the page (informational: cancelled is final)', async () => {
    const { closeSalesNavRun } = await import('../../services/salesNav/store');
    const w = await world();
    await lease(w, 'claim');
    const n = call(held(), { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    expect(await closeSalesNavRun(ctx, { runId: w.runId, status: 'cancelled', code: 'user_cancelled' }, w.store)).toBe('ok');
    expect(w.run()).toMatchObject({ status: 'cancelled', uncertain_page_index: 0, pending_page_index: null });
  });
  it('control: a LEGACY run keeps the pre-lease pause/resume (no uncertain page, resume re-reserves)', async () => {
    const { pauseHandler } = await import('../../apiHandlers/salesNav/extensionRoutes');
    const { resumeSalesNavRun } = await import('../../services/salesNav/store');
    const w = await world();
    await legacyNext(w);
    const p = call({ status: 'auth_expired', code: 'checkpoint' }, { id: w.runId });
    await pauseHandler(p.req, p.res, w.extDeps);
    expect(w.run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: null });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
  });
});

describe('S4-7: a reconciliation records WHO decided, WHEN, WHICH resolution, for WHICH page', () => {
  it('kept_unknown and then reopened: each decision is recorded on the run (the last one wins)', async () => {
    const { reconcileRunPage } = await import('../../services/salesNav/runLease');
    const w = await world();
    await lease(w, 'claim');
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    w.advance(SALESNAV_RUN_LEASE_TTL_SECONDS + 1);
    expect(await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store))
      .toMatchObject({ outcome: 'reconciliation_required' });
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'op-1', pageIndex: 0, resolution: 'outcome_unknown' }, w.store)).toMatchObject({ outcome: 'kept_unknown' });
    expect(w.run()).toMatchObject({ reconciled_by: 'op-1', reconcile_resolution: 'outcome_unknown', reconciled_page_index: 0 });
    expect(typeof w.run().reconciled_at).toBe('string');
    w.advance(5);
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'op-2', pageIndex: 0, resolution: 'confirmed_not_sent' }, w.store)).toMatchObject({ outcome: 'reopened' });
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', uncertain_page_index: null, reconciled_by: 'op-2',
      reconcile_resolution: 'confirmed_not_sent', reconciled_page_index: 0 });
  });
  it('a refused reconciliation (no actor / wrong page) records nothing', async () => {
    const { reconcileRunPage } = await import('../../services/salesNav/runLease');
    const w = await world();
    await lease(w, 'claim');
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(n.req, n.res, w.extDeps);
    w.advance(SALESNAV_RUN_LEASE_TTL_SECONDS + 1);
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: '', pageIndex: 0, resolution: 'confirmed_not_sent' }, w.store)).toMatchObject({ outcome: 'actor_required' });
    expect(await reconcileRunPage(ctx, w.runId, { expectedGeneration: Number(w.run().lease_generation), actor: 'op-1', pageIndex: 3, resolution: 'confirmed_not_sent' }, w.store)).toMatchObject({ outcome: 'page_mismatch' });
    expect(w.run().reconciled_by ?? null).toBeNull();
  });
});

describe('S4-9: a queued run left for customer intervention does not hold the member\'s slot forever', () => {
  const LIST_B = 'https://www.linkedin.com/sales/lists/people/4799';
  async function queuedWorld() {
    const db = fakeDb();
    await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
    const q = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: () => T0 });
    if (!('runId' in q)) throw new Error('no queued run');
    return { db, runId: q.runId, row: () => db.t.salesnav_extraction_runs.find((r) => r.id === q.runId)! };
  }
  it('after the stale window, a new start for the member closes the queued run (unknown/run_stale) and starts; control: before it, run_already_open', async () => {
    const w = await queuedWorld();
    const early = new Date(T0.getTime() + (SALESNAV_RUN_STALE_SECONDS - 1) * 1000);
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST_B }, { table: w.db.table, now: () => early })).toEqual({ refused: 'run_already_open' });
    expect(w.row().status).toBe('queued');
    const late = new Date(T0.getTime() + (SALESNAV_RUN_STALE_SECONDS + 1) * 1000);
    expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST_B }, { table: w.db.table, now: () => late })).toMatchObject({ canonicalUrl: LIST_B });
    expect(w.row()).toMatchObject({ status: 'unknown', status_code: 'run_stale' });
  });
  it('the Control Plane submit of a DIFFERENT list is no longer refused by a stale queued run; control: a fresh one still refuses', async () => {
    const { submitSalesNavExtraction } = await import('../../services/automationControlPlane/salesNavEngineSelection');
    const w = await queuedWorld();
    const deps = (now: Date) => ({
      gate: async () => ({ allowed: true, reason: 'cleared' }),
      governance: (async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g) as never,
      presence: { liveSessions: async () => [] },                // nobody online: customer intervention again
      store: { table: w.db.table, rpc: leaseRpc(w.db, null, () => now) as never, now: () => now },
      entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined,
    });
    // phase 3: the canonical MANUAL request (ONE request shape for every submitter)
    const asReq = (url: string) => ({ v: 1 as const, source: 'manual' as const, organizationId: ctx.organizationId, actingUserId: ctx.initiatedBy,
      provider: 'linkedin_sales_navigator', url, workflow: null, idempotencyKey: null, requestedPolicy: 'interactive' as const });
    const fresh = new Date(T0.getTime() + 10_000);
    expect(await submitSalesNavExtraction(asReq(LIST_B), deps(fresh)))
      .toEqual({ outcome: 'refused', reason: 'run_already_open', retryable: true });
    const late = new Date(T0.getTime() + (SALESNAV_RUN_STALE_SECONDS + 1) * 1000);
    const out = await submitSalesNavExtraction(asReq(LIST_B), deps(late));
    expect(out).toMatchObject({ outcome: 'customer_intervention_required', idempotent: false });
    expect(w.row()).toMatchObject({ status: 'unknown', status_code: 'run_stale' });
    // the SAME list resubmitted is still the same run (idempotent re-evaluation), however long it waited
    const again = await submitSalesNavExtraction(asReq(LIST_B), deps(new Date(late.getTime() + 10 * 60_000)));
    expect(again).toMatchObject({ outcome: 'customer_intervention_required', idempotent: true, runId: (out as any).runId });
  });
});
