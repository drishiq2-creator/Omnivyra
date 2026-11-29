/**
 * Review R-7 (Round 4): the /next provider-evidence check and the reservation decide on ONE read of the run.
 *
 * The race on db23c99ff: extensionRoutes.providerEvidenceBeforeReservation read the run (page 0 still reserved ->
 * "resubmit, no evidence needed"), then decideNextPage read it AGAIN. A page recorded concurrently in between (the
 * reservation cleared, the position advanced) made the loop reserve a NEW page (1) for a request that carried no
 * provider evidence. The fix evaluates the evidence inside decideNextPage, on its own read, immediately before a new
 * reservation (the providerEvidence hook), so "new reservation" always implies "evidence checked". The reservation
 * itself stays fenced by the lease exactly as before.
 *
 * The interleaving is a fake-store hook: the run row is changed (as recordSalesNavPage would leave it) right before the
 * N-th read of salesnav_extraction_runs during the /next under test. Failing control: on db23c99ff the first test is
 * red (page 1 reserved, a second quota consume, answer 'read'). Synthetic only.
 */
import { leaseHandler, nextHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

export {};

const ORG = 'org-auth-r7';
const USER = 'user-auth-r7';
const M1 = 'ACoAAAauthRace70001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9097';
const T0 = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const INSTANCE = 'inst-auth-r7-001';
const held = { leaseGeneration: 1, leaseInstance: INSTANCE };
const FRESH = { source: 'linkedin_tab', observedAgeMs: 500 };

function call(body: unknown, id: string) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query: { id }, body } as any, res };
}

async function world() {
  const db = fakeDb();
  // the interleaving hook: before the N-th read of the runs table, apply `mutate` once
  const hook: { reads: number; at: number; mutate: (() => void) | null } = { reads: 0, at: 0, mutate: null };
  const table = (n: string) => {
    const q = db.table(n);
    if (n !== 'salesnav_extraction_runs') return q;
    const select = q.select.bind(q);
    q.select = (...x: unknown[]) => {
      hook.reads += 1;
      if (hook.mutate && hook.reads === hook.at) { const m = hook.mutate; hook.mutate = null; m(); }
      return select(...x);
    };
    return q;
  };
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => T0);
  const store = { table: table as never, rpc: rpc as never, now: () => T0 };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: () => T0 });
  if (!('runId' in r)) throw new Error('no run');
  for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; x.uncertain_page_index ??= null; }
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store, secretFor: () => 'test-only-secret', now: () => T0,
    heartbeat: async () => undefined, attestationRequired: true,
  };
  const l = call({ action: 'claim', leaseInstance: INSTANCE }, r.runId);
  await leaseHandler(l.req, l.res, deps);
  expect(l.res._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
  const run = () => db.t.salesnav_extraction_runs[0];
  const next = async (b: Record<string, unknown>) => { const n = call({ ...b, ...held }, r.runId); await nextHandler(n.req, n.res, deps); return n.res; };
  // the scenario exists: WITH evidence, page 0 is reserved (one consume)
  expect((await next({ attestedMemberId: URN, attestation: FRESH }))._json).toMatchObject({ command: 'read', pageIndex: 0 });
  expect(run()).toMatchObject({ pending_page_index: 0, next_page_index: 0 });
  expect(quota).toHaveBeenCalledTimes(1);
  /** What a concurrent recordSalesNavPage of page 0 leaves on the row: the reservation cleared, the position advanced. */
  const recordPage0 = () => Object.assign(run(), { pending_page_index: null, pending_granted: null, next_page_index: 1, pages_read: 1 });
  return { hook, quota, run, next, recordPage0 };
}

describe('R-7: a page recorded between two reads can never yield a reservation without provider evidence', () => {
  it('the page is recorded right AFTER the first run read of this /next (the old pre-check\'s window): no new page is reserved', async () => {
    const w = await world();
    w.hook.reads = 0; w.hook.at = 3; w.hook.mutate = w.recordPage0;       // before the 3rd read (db23c99ff: decideNextPage's)
    const r = await w.next({ attestedMemberId: URN });                    // NO attestation: no evidence for a NEW page
    expect(r._json?.command).not.toBe('read');
    expect(w.quota).toHaveBeenCalledTimes(1);                             // never a second consume
    expect(w.run().pending_page_index).not.toBe(1);
  });

  it('the page is recorded before the loop\'s own read: the NEW page is evidence-checked -> paused auth_expired, nothing reserved', async () => {
    const w = await world();
    w.hook.reads = 0; w.hook.at = 2; w.hook.mutate = w.recordPage0;
    const r = await w.next({ attestedMemberId: URN });
    expect(r._json).toEqual({ command: 'paused', status: 'auth_expired', code: 'logged_out', reason: 'provider_attestation_absent' });
    expect(w.run()).toMatchObject({ status: 'auth_expired', pending_page_index: null, next_page_index: 1 });
    expect(w.quota).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: the same race WITH a fresh attestation reserves page 1 (fenced, one more consume)', async () => {
    const w = await world();
    w.hook.reads = 0; w.hook.at = 2; w.hook.mutate = w.recordPage0;
    expect((await w.next({ attestedMemberId: URN, attestation: FRESH }))._json).toMatchObject({ command: 'read', pageIndex: 1 });
    expect(w.run()).toMatchObject({ pending_page_index: 1 });
    expect(w.quota).toHaveBeenCalledTimes(2);
  });

  it('CONTROL: no race, page 0 still reserved -> resubmit (no evidence needed, nothing navigated, nothing consumed)', async () => {
    const w = await world();
    expect((await w.next({ attestedMemberId: URN }))._json).toEqual({ command: 'resubmit', pageIndex: 0 });
    expect(w.quota).toHaveBeenCalledTimes(1);
  });
});
