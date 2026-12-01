/**
 * Round 4 (Agent A) - the extension engine may not start a provider operation without POSITIVE provider evidence.
 *
 * Owner rule: a request may exist while it waits for LinkedIn sign-in; the engine may be assigned and may claim the
 * lease; but no page is reserved (the extension navigates only to a reserved page) unless THIS /next carries the
 * signed-in member (attestedMemberId, the existing field) and - when sent, or when SALESNAV_EXTENSION_ATTESTATION_REQUIRED
 * is anything but exactly 'false' (the default) - a fresh tab observation { source: 'linkedin_tab', observedAgeMs <= 60000 }. A heartbeat never counts.
 *
 * REAL routes / loop / store over the shared fake 073 store and the lease double (salesNavLeaseFake follows
 * 20270315000020). Every refusal is paired with the CONTROL that passes (the evidence present). Failing control on
 * 69eefa570 (run with this file copied there): every "paused auth_expired" expectation fails - base reserves the page
 * ('read') when the attestation is missing / stale / malformed, and CLOSES the run refused/member_mismatch (terminal)
 * when attestedMemberId is absent.
 * Synthetic fixtures only: no LinkedIn, no network, no Production.
 */
import { leaseHandler, nextHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember, resumeSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { eligibilityFor } from '../../services/sessionAvailability/sessionAvailability';
import { describeRunExecution } from '../../services/automationControlPlane/customerExecutionStatus';
import type { ExtensionMemberBindingPort } from '../../services/salesNav/memberBinding';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-auth-a';
const USER = 'user-auth-a';
const M1 = 'ACoAAAauthElig000001';
const M2 = 'ACoAAAauthElig000002';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9091';
const T0 = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-auth-00001';
const FRESH = { source: 'linkedin_tab', observedAgeMs: 1_500 };

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body } as any, res };
}

async function world(over: Partial<SalesNavExtensionDeps> = {}, opts: { lease?: boolean } = { lease: true }) {
  const db = fakeDb();
  const clock = () => T0;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; x.uncertain_page_index ??= null; }
  const heartbeat = jest.fn(async () => undefined);
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never,
    legalCleared: () => true, store, screen: jest.fn() as never, ingest: jest.fn() as never, secretFor: () => 'test-only-secret', now: clock,
    heartbeat, ...over,
  };
  const run = () => db.t.salesnav_extraction_runs[0];
  if (opts.lease) {
    const l = call({ action: 'claim', leaseInstance: INSTANCE }, { id: r.runId });
    await leaseHandler(l.req, l.res, extDeps);
    // the scenario EXISTS: the engine is assigned and HOLDS the lease (claim is allowed without provider evidence)
    expect(l.res._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
  }
  return { db, rpc, quota, store, extDeps, runId: r.runId, run, heartbeat };
}
type W = Awaited<ReturnType<typeof world>>;
const held = { leaseGeneration: 1, leaseInstance: INSTANCE };
async function next(w: W, b: Record<string, unknown>, deps: SalesNavExtensionDeps = w.extDeps) {
  const n = call(b, { id: w.runId });
  await nextHandler(n.req, n.res, deps);
  return n.res;
}
/** Nothing was reserved and no cap was spent: the extension has no page it may navigate to. */
function nothingReserved(w: W) {
  expect(w.run()).toMatchObject({ pending_page_index: null, pending_granted: null, uncertain_page_index: null, next_page_index: 0, pages_read: 0 });
  expect(w.quota).not.toHaveBeenCalled();
}
const PAUSED = { command: 'paused', status: 'auth_expired', code: 'logged_out' };

describe('CONTROL: with positive evidence the first page is reserved exactly as before', () => {
  it('attestedMemberId of the bound member + a fresh tab observation -> read; the page is reserved', async () => {
    const w = await world();
    const r = await next(w, { attestedMemberId: URN, attestation: FRESH, ...held });
    expect(r._json).toMatchObject({ command: 'read', pageIndex: 0 });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
    expect(w.quota).toHaveBeenCalledTimes(1);
  });
  it('ROLLBACK only (attestationRequired false): attestedMemberId alone, in THIS request, reserves', async () => {
    const w = await world({ attestationRequired: false });
    expect((await next(w, { attestedMemberId: URN, ...held }))._json).toMatchObject({ command: 'read' });
  });
});

describe('an unauthenticated engine cannot start a provider operation', () => {
  it('no signed-in member in the request (the tab read failed: LinkedIn signed out) -> paused auth_expired/logged_out, nothing reserved', async () => {
    const w = await world();
    const r = await next(w, { ...held });
    expect(r._status).toBe(200);
    expect(r._json).toEqual({ ...PAUSED, reason: 'provider_identity_absent' });
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', closed_at: null });
    nothingReserved(w);
    // the customer is told to sign in to LinkedIn, and the run is RESUMABLE (not refused / closed)
    expect(describeRunExecution({ status: 'auth_expired', code: 'logged_out', activeRoute: 'extension', selectionReason: 'extension_eligible',
      selectionDetail: null, reconciliationRequired: false, neverStarted: false }).actions.map((a) => a.code)).toEqual(['sign_in_linkedin']);
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
    // after the customer signs in, the SAME run continues once the evidence is present (control)
    expect((await next(w, { attestedMemberId: URN, attestation: FRESH, ...held }))._json).toMatchObject({ command: 'read', pageIndex: 0 });
  });

  it('attestation REQUIRED: the stored member alone (no tab observation) is not authentication -> paused, nothing reserved', async () => {
    const w = await world({ attestationRequired: true });
    expect((await next(w, { attestedMemberId: URN, ...held }))._json).toEqual({ ...PAUSED, reason: 'provider_attestation_absent' });
    nothingReserved(w);
  });
  it('CONTROL (required): the same request WITH a fresh tab observation reserves', async () => {
    const w = await world({ attestationRequired: true });
    expect((await next(w, { attestedMemberId: URN, attestation: FRESH, ...held }))._json).toMatchObject({ command: 'read' });
  });

  it.each([
    ['stale (60001 ms)', { source: 'linkedin_tab', observedAgeMs: 60_001 }, 'provider_attestation_stale'],
    ['source is the heartbeat', { source: 'heartbeat', observedAgeMs: 10 }, 'provider_attestation_malformed'],
    ['negative age', { source: 'linkedin_tab', observedAgeMs: -1 }, 'provider_attestation_malformed'],
    ['age not an integer', { source: 'linkedin_tab', observedAgeMs: '5' }, 'provider_attestation_malformed'],
    ['extra key', { source: 'linkedin_tab', observedAgeMs: 5, memberId: URN }, 'provider_attestation_malformed'],
    ['not an object', 'linkedin_tab', 'provider_attestation_malformed'],
  ])('a sent attestation that is %s -> paused, nothing reserved', async (_n, attestation, reason) => {
    const w = await world();
    expect((await next(w, { attestedMemberId: URN, attestation, ...held }))._json).toEqual({ ...PAUSED, reason });
    nothingReserved(w);
  });
  it('CONTROL: exactly 60000 ms old is still fresh', async () => {
    const w = await world();
    expect((await next(w, { attestedMemberId: URN, attestation: { source: 'linkedin_tab', observedAgeMs: 60_000 }, ...held }))._json).toMatchObject({ command: 'read' });
  });
});

describe('a heartbeat alone cannot establish authentication', () => {
  it('the session IS heartbeating and availability says the extension is eligible - still no page without the request\'s evidence', async () => {
    const w = await world({ attestationRequired: true });
    // the scenario exists: a fresh salesnav heartbeat of the bound user makes the extension ELIGIBLE (D's read)
    const hb = rowsTable([{ user_id: USER, org_id: ORG, product: 'salesnav', last_seen: new Date(T0.getTime() - 5_000).toISOString().replace('Z', ''),
      expires_at: new Date(T0.getTime() + 12 * 3600_000).toISOString().replace('Z', '') }]);
    const binding: ExtensionMemberBindingPort = {
      path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({ reason: 'store_unreadable' }) as never,
    };
    const av = await eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'interactive' }, {
      table: hb.table, now: () => T0, binding, membership: async () => ({ ok: true }) as never,
      providerAuth: async () => ({ state: 'unknown', observedAt: null, source: null }),
    });
    expect(av).toMatchObject({ eligible: true, session: { connectivity: 'online', providerAuth: { state: 'unknown' } } });
    // every signed call is a heartbeat: this /next IS one (the heartbeat writer runs), yet nothing is reserved
    const r = await next(w, { attestedMemberId: URN, ...held });
    expect(w.heartbeat).toHaveBeenCalled();
    expect(r._json).toEqual({ ...PAUSED, reason: 'provider_attestation_absent' });
    nothingReserved(w);
  });
  it('default config: a heartbeating session that sends no member is paused too (a heartbeat is not the member)', async () => {
    const w = await world();
    const r = await next(w, { leaseGeneration: 1, leaseInstance: INSTANCE });
    expect(w.heartbeat).toHaveBeenCalled();
    expect(r._json).toEqual({ ...PAUSED, reason: 'provider_identity_absent' });
    nothingReserved(w);
  });
});

describe('account mismatch prevents execution', () => {
  it('a positively attested OTHER member -> the loop\'s refused/member_mismatch close; nothing reserved, even with a fresh observation', async () => {
    const w = await world();
    const r = await next(w, { attestedMemberId: `urn:li:fsd_profile:${M2}`, attestation: FRESH, ...held });
    expect(r._json).toEqual({ command: 'stop', status: 'refused', code: 'member_mismatch' });
    expect(w.run()).toMatchObject({ status: 'refused', status_code: 'member_mismatch', pending_page_index: null });
    expect(w.quota).not.toHaveBeenCalled();
  });
});

describe('leases, fencing and unknown-outcome handling are preserved', () => {
  it('an UNFENCED caller without evidence (no lease presented) changes nothing: 409 LEASE_REQUIRED, the run stays running', async () => {
    const w = await world();
    const r = await next(w, {});
    expect(r._status).toBe(409);
    expect(r._json).toMatchObject({ error: 'LEASE_REQUIRED' });
    expect(w.run()).toMatchObject({ status: 'running', status_code: null });
    nothingReserved(w);
  });
  it('a superseded generation without evidence: 409 LEASE_FENCED, nothing written', async () => {
    const w = await world();
    const r = await next(w, { leaseGeneration: 7, leaseInstance: INSTANCE });
    expect(r._status).toBe(409);
    expect(r._json).toMatchObject({ error: 'LEASE_FENCED' });
    expect(w.run()).toMatchObject({ status: 'running' });
  });
  it('a page already reserved by this holder: /next answers resubmit with NO attestation even when required (nothing is navigated; never paused over it)', async () => {
    const w = await world();
    expect((await next(w, { attestedMemberId: URN, attestation: FRESH, ...held }))._json).toMatchObject({ command: 'read' });
    const again = await next(w, { attestedMemberId: URN, ...held }, { ...w.extDeps, attestationRequired: true });
    expect(again._json).toEqual({ command: 'resubmit', pageIndex: 0 });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
  });
  it('a closed governance read outranks the auth pause: the loop closes refused/gate_closed (as before), nothing reserved', async () => {
    const w = await world();
    const closed: SalesNavExtensionDeps = { ...w.extDeps, gate: async () => ({ allowed: false, reason: 'tenant_flag_off:salesnav' }) };
    const r = await next(w, { attestedMemberId: URN, attestation: { source: 'linkedin_tab', observedAgeMs: 999_999 }, ...held }, closed);
    expect(r._json).toEqual({ command: 'stop', status: 'refused', code: 'gate_closed' });
    nothingReserved(w);
  });
});

describe('legacy runs (no lease ever taken: released pre-lease builds) are unchanged and fail safe', () => {
  it('attestedMemberId present -> read (pre-lease contract); absent -> refused/member_mismatch, nothing reserved', async () => {
    const ok = await world({}, { lease: false });
    expect(ok.run().lease_generation ?? 0).toBe(0);
    expect((await next(ok, { attestedMemberId: URN }))._json).toMatchObject({ command: 'read' });
    const none = await world({ attestationRequired: true }, { lease: false });
    expect((await next(none, {}))._json).toEqual({ command: 'stop', status: 'refused', code: 'member_mismatch' });
    expect(none.run()).toMatchObject({ pending_page_index: null });
    expect(none.quota).not.toHaveBeenCalled();
  });
});
