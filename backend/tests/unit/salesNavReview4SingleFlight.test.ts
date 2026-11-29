/**
 * Review 4 F-4: loop.submitPage ingests BEFORE it records, and had no single-flight guard: two concurrent /pages of
 * the same reservation (a holder's resubmit while its first submission is still working) BOTH ingested. Fix: the
 * submission atomically claims the reservation (store.claimPageSubmission, page_submit_claimed_at) before anything
 * is screened or ingested; the loser ingests nothing and answers 503 PAGE_SUBMIT_IN_PROGRESS (unconfirmed - the
 * client keeps its outcome and resubmits, then gets page_already_recorded).
 * Deterministic interleaving: the winner's ingest is held on a gate while the loser runs to completion. Real loop +
 * real store + real extension routes over the shared fake 073 store (filters applied) and the lease double.
 */
import { nextHandler, pagesHandler, leaseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { extensionLeaseOwner } from '../../services/salesNav/runLease';
import {
  bindSalesNavMember, claimPageSubmission, SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS, startSalesNavRun,
} from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAsingleFlight01';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9901';
const T0 = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-single-0001';
const EXT = extensionLeaseOwner(SESSION, INSTANCE) as string;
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
  /** ingest hook: a test can hold the next ingest on a gate, or make it throw */
  const hooks: { gate: Promise<void> | null; entered: (() => void) | null; throwOnce: boolean } = { gate: null, entered: null, throwOnce: false };
  const ingest = jest.fn(async ({ records }: any) => {
    if (hooks.entered) { const e = hooks.entered; hooks.entered = null; e(); }
    if (hooks.gate) { const g = hooks.gate; hooks.gate = null; await g; }
    if (hooks.throwOnce) { hooks.throwOnce = false; throw new Error('synthetic ingest crash'); }
    return {
      organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
      outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
    };
  });
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store,
    screen: screen as never, ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock,
  };
  return {
    db, store, ingest, hooks, extDeps, runId: r.runId,
    run: () => db.t.salesnav_extraction_runs[0],
    advance: (s: number) => { now = new Date(now.getTime() + s * 1000); },
  };
}
type W = Awaited<ReturnType<typeof world>>;

const lease = (gen: unknown) => (gen === null ? {} : { leaseGeneration: gen, leaseInstance: INSTANCE });
async function next(w: W, gen: unknown = 1) {
  const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, ...lease(gen) }, { id: w.runId });
  await nextHandler(n.req, n.res, w.extDeps);
  return n.res;
}
async function page(w: W, gen: unknown = 1, pageIndex = 0) {
  const p = call({
    pageIndex, finalUrl: pageIndex === 0 ? LIST : `${LIST}?page=${pageIndex + 1}`, outcome: 'ok', hasNextPage: true, listTotal: 60,
    reader_version: 'snr-1', leads: [lead(`keyS${pageIndex}0001`), lead(`keyS${pageIndex}0002`)], attestedMemberId: URN, ...lease(gen),
  }, { id: w.runId });
  await pagesHandler(p.req, p.res, w.extDeps);
  return p.res;
}
async function claimLease(w: W) {
  const l = call({ action: 'claim', leaseInstance: INSTANCE }, { id: w.runId });
  await leaseHandler(l.req, l.res, w.extDeps);
  expect(l.res._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
}
/** Start a submission whose ingest is held; resolves once it is INSIDE ingest. */
async function heldSubmission(w: W, gen: unknown) {
  let open!: () => void;
  w.hooks.gate = new Promise<void>((r) => { open = r; });
  const inside = new Promise<void>((r) => { w.hooks.entered = r; });
  const first = page(w, gen);
  await inside;
  return { first, open };
}

describe('F-4: one reservation is submitted (screened + ingested) by ONE submission at a time', () => {
  it('interleaved: while the first submission is INSIDE ingest, a second one ingests nothing and is PAGE_SUBMIT_IN_PROGRESS (503)', async () => {
    const w = await world();
    await claimLease(w);
    expect((await next(w))._json.command).toBe('read');
    const { first, open } = await heldSubmission(w, 1);
    expect(w.ingest).toHaveBeenCalledTimes(1);                         // the scenario exists: the first is mid-ingest
    expect(w.run().page_submit_claimed_at).toBe(T0.toISOString());
    const second = await page(w, 1);
    expect(second._status).toBe(503);
    expect(second._json).toMatchObject({ error: 'PAGE_SUBMIT_IN_PROGRESS' });
    expect(w.ingest).toHaveBeenCalledTimes(1);                         // the loser never reached ingest
    expect(w.run()).toMatchObject({ pages_read: 0, pending_page_index: 0 });
    open();
    expect((await first)._status).toBe(200);
    expect(w.run()).toMatchObject({ pages_read: 1, next_page_index: 1, pending_page_index: null, page_submit_claimed_at: null });
    // the loser's client resubmits later: recorded meanwhile -> page_already_recorded, still one ingest
    expect((await page(w, 1))._json).toMatchObject({ recorded: false, reason: 'page_already_recorded' });
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });

  it('a LEGACY run (no lease) is single-flight too', async () => {
    const w = await world();
    expect((await next(w, null))._json.command).toBe('read');
    const { first, open } = await heldSubmission(w, null);
    const second = await page(w, null);
    expect(second._json).toMatchObject({ error: 'PAGE_SUBMIT_IN_PROGRESS' });
    open();
    expect((await first)._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });

  it('a submission that fails after its claim (ingest throws) gives the claim back: the resubmission proceeds', async () => {
    const w = await world();
    await claimLease(w);
    await next(w);
    w.hooks.throwOnce = true;
    await expect(page(w, 1)).rejects.toThrow('synthetic ingest crash');
    expect(w.run()).toMatchObject({ pending_page_index: 0, pages_read: 0, page_submit_claimed_at: null });
    expect((await page(w, 1))._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(2);
  });

  it('a claim left by a submitter that died is void after SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS (never a permanent stall)', async () => {
    const w = await world();
    await claimLease(w);
    await next(w);
    // the submitter claimed, then its process died (nothing released the claim)
    expect(await claimPageSubmission(ctx, { runId: w.runId, pageIndex: 0, fence: { owner: EXT, generation: 1 } }, w.store)).toEqual({ claimed: T0.toISOString() });
    expect((await page(w, 1))._json).toMatchObject({ error: 'PAGE_SUBMIT_IN_PROGRESS' });
    expect(w.ingest).not.toHaveBeenCalled();
    // the run's holder is alive: it keeps renewing its lease while the claim ages
    w.advance(60);
    const renew = call({ action: 'renew', leaseGeneration: 1, leaseInstance: INSTANCE }, { id: w.runId });
    await leaseHandler(renew.req, renew.res, w.extDeps);
    expect(renew.res._json).toMatchObject({ outcome: 'renewed' });
    w.advance(SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS - 60 - 1);
    expect((await page(w, 1))._json).toMatchObject({ error: 'PAGE_SUBMIT_IN_PROGRESS' });   // 1 s before the void
    w.advance(2);
    expect((await page(w, 1))._status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: sequential submissions of successive pages are unaffected (each page claims, records, clears)', async () => {
    const w = await world();
    await claimLease(w);
    await next(w);
    expect((await page(w, 1, 0))._status).toBe(200);
    expect((await next(w))._json).toMatchObject({ command: 'read', pageIndex: 1 });
    expect((await page(w, 1, 1))._status).toBe(200);
    expect(w.run()).toMatchObject({ pages_read: 2, page_submit_claimed_at: null });
    expect(w.ingest).toHaveBeenCalledTimes(2);
  });

  it('CONTROL: the claim respects the fence - a superseded generation claims nothing', async () => {
    const w = await world();
    await claimLease(w);
    await next(w);
    expect(await claimPageSubmission(ctx, { runId: w.runId, pageIndex: 0, fence: { owner: EXT, generation: 9 } }, w.store)).toBe('not_claimed');
    expect(await claimPageSubmission(ctx, { runId: w.runId, pageIndex: 1, fence: { owner: EXT, generation: 1 } }, w.store)).toBe('not_claimed');
    expect(w.run().page_submit_claimed_at ?? null).toBeNull();
  });
});
