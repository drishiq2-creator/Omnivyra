/**
 * Round 4 follow-up (Control Tower): strict extension attestation is the DEFAULT, fail-safe.
 * SALESNAV_EXTENSION_ATTESTATION_REQUIRED: required unless EXACTLY 'false' (the rollback). Driven through the REAL
 * env read (no deps override) and the REAL /next route over the fake 073 store + lease double.
 *
 * Failing controls:
 *   - on ce18f8843 (previous head: only 'true' required): unset / '' / 'garbage' / 'FALSE' / '0' were ACCEPTED ('read',
 *     page reserved) -> those it.each rows fail there;
 *   - on 69eefa570 (no gate): every refusal row fails (attestedMemberId alone reserved the page; a stale attestation
 *     was ignored).
 * Synthetic only.
 */
import { leaseHandler, nextHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

export {};

const ENV = 'SALESNAV_EXTENSION_ATTESTATION_REQUIRED';
const ORG = 'org-auth-def';
const USER = 'user-auth-def';
const M1 = 'ACoAAAauthDefault001';
const M2 = 'ACoAAAauthDefault002';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9094';
const T0 = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const INSTANCE = 'inst-auth-def-01';
const held = { leaseGeneration: 1, leaseInstance: INSTANCE };
const FRESH = { source: 'linkedin_tab', observedAgeMs: 800 };

function call(body: unknown, id: string) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query: { id }, body } as any, res };
}

async function world() {
  const db = fakeDb();
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => T0);
  const store = { table: db.table, rpc: rpc as never, now: () => T0 };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: () => T0 });
  if (!('runId' in r)) throw new Error('no run');
  for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; x.uncertain_page_index ??= null; }
  // NO attestationRequired override: the production env read decides
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store, secretFor: () => 'test-only-secret', now: () => T0,
    heartbeat: async () => undefined,
  };
  const l = call({ action: 'claim', leaseInstance: INSTANCE }, r.runId);
  await leaseHandler(l.req, l.res, deps);
  expect(l.res._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });    // assigned + lease held
  const run = () => db.t.salesnav_extraction_runs[0];
  const next = async (b: Record<string, unknown>) => { const n = call({ ...b, ...held }, r.runId); await nextHandler(n.req, n.res, deps); return n.res; };
  return { quota, run, next };
}
type W = Awaited<ReturnType<typeof world>>;
/** No reservation was written: no pending page, no cap consumed, the run is PAUSED (resumable), not failed. */
function refusedPaused(w: W, r: any, reason: string) {
  expect(r._status).toBe(200);
  expect(r._json).toEqual({ command: 'paused', status: 'auth_expired', code: 'logged_out', reason });
  expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', closed_at: null,
    pending_page_index: null, pending_granted: null, uncertain_page_index: null, pages_read: 0 });
  expect(w.quota).not.toHaveBeenCalled();
}

const saved = process.env[ENV];
afterEach(() => { if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved; });
const setEnv = (v: string | undefined) => { if (v === undefined) delete process.env[ENV]; else process.env[ENV] = v; };

describe('the default is REQUIRED: attestedMemberId without an attestation is refused before any reservation', () => {
  it.each([
    ['unset', undefined], ['empty', ''], ['"true"', 'true'], ['garbage', 'garbage'], ['"FALSE"', 'FALSE'], ['"0"', '0'], ['" false"', ' false'],
  ])('%s -> paused auth_expired/logged_out (provider_attestation_absent), no reservation row', async (_n, v) => {
    setEnv(v);
    const w = await world();
    refusedPaused(w, await w.next({ attestedMemberId: URN }), 'provider_attestation_absent');
  });
  it('ROLLBACK "false" exactly -> accepted (the page is reserved)', async () => {
    setEnv('false');
    const w = await world();
    expect((await w.next({ attestedMemberId: URN }))._json).toMatchObject({ command: 'read', pageIndex: 0 });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
    expect(w.quota).toHaveBeenCalledTimes(1);
  });
});

describe('under the default', () => {
  beforeEach(() => setEnv(undefined));
  it('a fresh linkedin_tab attestation of the bound member -> accepted (control)', async () => {
    const w = await world();
    expect((await w.next({ attestedMemberId: URN, attestation: FRESH }))._json).toMatchObject({ command: 'read', pageIndex: 0 });
    expect(w.run()).toMatchObject({ pending_page_index: 0 });
  });
  it('observedAgeMs over the bound (60001) -> refused, no reservation row; CONTROL 60000 accepted', async () => {
    const w = await world();
    refusedPaused(w, await w.next({ attestedMemberId: URN, attestation: { source: 'linkedin_tab', observedAgeMs: 60_001 } }), 'provider_attestation_stale');
    const ok = await world();
    expect((await ok.next({ attestedMemberId: URN, attestation: { source: 'linkedin_tab', observedAgeMs: 60_000 } }))._json).toMatchObject({ command: 'read' });
  });
  it('a malformed attestation -> refused, no reservation row', async () => {
    const w = await world();
    refusedPaused(w, await w.next({ attestedMemberId: URN, attestation: { source: 'stored_binding', observedAgeMs: 1 } }), 'provider_attestation_malformed');
  });
  it('a mismatched member (even with a fresh attestation) -> refused member_mismatch, no reservation row', async () => {
    const w = await world();
    expect((await w.next({ attestedMemberId: `urn:li:fsd_profile:${M2}`, attestation: FRESH }))._json)
      .toEqual({ command: 'stop', status: 'refused', code: 'member_mismatch' });
    expect(w.run()).toMatchObject({ pending_page_index: null, pending_granted: null, pages_read: 0 });
    expect(w.quota).not.toHaveBeenCalled();
  });
});
