/**
 * Round 4 (Agent A) - engine choice when ONE engine is unauthenticated (task 3), under the default interactive order:
 *   the extension when eligible -> Playwright when eligible AND authorised -> customer intervention.
 *
 *   - ASSIGNMENT may proceed without provider authentication (owner rule): the only provider-auth fact known at
 *     assignment is Playwright's stored session (rpa_sessions reauth_required after a login wall -> session_invalid),
 *     so an engine known to be unauthenticated there is passed over for the eligible alternative - before any run is
 *     started, i.e. before any provider operation.
 *   - Execution then needs each engine's OWN positive evidence (authEligibilityExtensionNext / PlaywrightDispatch):
 *     the alternative is never "trusted because the other one failed".
 *   - Once an engine was assigned and stopped for authentication, NOTHING switches it automatically: the run stays
 *     paused for the customer (a resubmission returns the same run on the same engine, no selection is written), and
 *     a run whose page may have been read is never re-selected (only confirmed_not_sent may ever be handed off).
 * Failing controls: each selection assertion is paired with the inverted availability answer (the other engine wins);
 * the extension-pause leg fails on 69eefa570 (base reserves the page / closes the run refused instead of pausing).
 * Synthetic only.
 */
import {
  evaluateEngineEligibility, submitSalesNavExtraction, type EngineSelectionDeps, type SalesNavAvailability,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import { leaseHandler, nextHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { mayHandOffAutomatically } from '../../services/salesNav/runLease';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-auth-fb';
const USER = 'user-auth-fb';
const M1 = 'ACoAAAauthFallback01';
const LIST = 'https://www.linkedin.com/sales/lists/people/9093';
const NOW = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const OPEN_GATES = { extension: { allowed: true, reason: 'cleared' }, rpa: { allowed: true, reason: 'cleared' } } as never;

type Answer = { eligible: true } | { eligible: false; reason: string };
const availability = (ext: Answer, rpa: Answer): SalesNavAvailability => ({
  extension: { eligibilityFor: jest.fn(async () => ext) }, rpa: { eligibilityFor: jest.fn(async () => rpa) },
});
const YES: Answer = { eligible: true };
const RPA_UNAUTH: Answer = { eligible: false, reason: 'session_session_invalid' };   // stored session reauth_required
const EXT_OFFLINE: Answer = { eligible: false, reason: 'no_live_session' };

async function world(av: SalesNavAvailability) {
  const db = fakeDb();
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const deps: EngineSelectionDeps = {
    gate: OPEN, governance: TPIG_PASS_THROUGH as never, store, availability: av,
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined,
  };
  const submit = () => submitSalesNavExtraction({
    v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, workflow: null, idempotencyKey: null,
    requestedPolicy: 'interactive', provider: 'linkedin_sales_navigator', url: LIST,
  } as never, deps);
  const run = () => db.t.salesnav_extraction_runs[0];
  return { db, rpc, quota, store, deps, submit, run };
}

describe('assignment: an engine known to be unauthenticated is passed over for the eligible alternative', () => {
  it('Playwright\'s stored session needs sign-in, the extension is eligible -> the extension', async () => {
    const r = await evaluateEngineEligibility(ctx, M1, OPEN_GATES, { availability: availability(YES, RPA_UNAUTH) }, 'interactive');
    expect(r).toMatchObject({ engine: 'extension', reason: 'extension_eligible' });
  });
  it('the extension is not available, Playwright is eligible and authorised -> Playwright (the alternative)', async () => {
    const r = await evaluateEngineEligibility(ctx, M1, OPEN_GATES, { availability: availability(EXT_OFFLINE, YES) }, 'interactive');
    expect(r).toMatchObject({ engine: 'rpa', reason: 'playwright_eligible' });
  });
  it('CONTROL (the order): both eligible -> the extension first', async () => {
    const av = availability(YES, YES);
    expect(await evaluateEngineEligibility(ctx, M1, OPEN_GATES, { availability: av }, 'interactive')).toMatchObject({ engine: 'extension' });
    expect(av.rpa!.eligibilityFor).not.toHaveBeenCalled();
  });
  it('the extension unavailable AND Playwright unauthenticated -> customer intervention (nothing executes), both reasons named', async () => {
    const r = await evaluateEngineEligibility(ctx, M1, OPEN_GATES, { availability: availability(EXT_OFFLINE, RPA_UNAUTH) }, 'interactive');
    expect(r).toEqual({ engine: null, reason: 'customer_intervention_required', detail: 'extension:no_live_session,playwright:session_session_invalid' });
  });
  it('end to end: the queued run is assigned to Playwright with NOTHING attempted (no reservation, no cap spent)', async () => {
    const w = await world(availability(EXT_OFFLINE, YES));
    expect(await w.submit()).toMatchObject({ outcome: 'engine_selected', engine: 'rpa', reason: 'playwright_eligible' });
    expect(w.run()).toMatchObject({ status: 'running', active_route: 'rpa', pages_read: 0 });
    expect(w.run().pending_page_index ?? null).toBeNull();
    expect(w.quota).not.toHaveBeenCalled();
  });
});

describe('after assignment nothing switches automatically', () => {
  const extDeps = (w: Awaited<ReturnType<typeof world>>): SalesNavExtensionDeps => ({
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), gate: OPEN,
    governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store: w.store, secretFor: () => 'test-only-secret', now: () => NOW,
    heartbeat: async () => undefined,
  });
  const call = (body: unknown, id: string) => {
    const res: any = { _status: 0, _json: undefined as any };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    res.setHeader = () => undefined;
    return { req: { method: 'POST', query: { id }, body } as any, res };
  };

  it('the extension was assigned but is NOT signed in to LinkedIn: paused auth_expired, nothing attempted; a resubmit keeps the run on the extension', async () => {
    const w = await world(availability(YES, YES));                    // Playwright IS eligible as well
    const s = await w.submit();
    expect(s).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    const runId = (s as { runId: string }).runId;
    for (const x of w.db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; x.uncertain_page_index ??= null; }
    const l = call({ action: 'claim', leaseInstance: 'inst-auth-fb-001' }, runId);
    await leaseHandler(l.req, l.res, extDeps(w));
    expect(l.res._json).toMatchObject({ outcome: 'claimed' });
    const n = call({ leaseGeneration: l.res._json.leaseGeneration, leaseInstance: 'inst-auth-fb-001' }, runId);
    await nextHandler(n.req, n.res, extDeps(w));
    expect(n.res._json).toMatchObject({ command: 'paused', status: 'auth_expired', code: 'logged_out' });
    expect(w.run()).toMatchObject({ status: 'auth_expired', active_route: 'extension', pending_page_index: null, pages_read: 0 });
    expect(w.quota).not.toHaveBeenCalled();
    const selects = w.rpc.calls.filter((c) => c === 'salesnav_run_select_engine').length;
    // the customer resubmits: the SAME run, the SAME engine - never re-routed behind the customer's back
    expect(await w.submit()).toMatchObject({ outcome: 'existing_run', runId, engine: 'extension' });
    expect(w.rpc.calls.filter((c) => c === 'salesnav_run_select_engine').length).toBe(selects);
  });

  it('a run whose page may have been read is never re-selected or handed off; CONTROL: nothing reserved -> confirmed_not_sent may be', async () => {
    const w = await world(availability(YES, YES));
    const s = await w.submit();
    const runId = (s as { runId: string }).runId;
    Object.assign(w.run(), { status: 'running', pending_page_index: 0, pending_granted: 5, lease_owner: null, lease_expires_at: null, uncertain_page_index: null });
    expect(mayHandOffAutomatically(w.run() as never, NOW.getTime())).toBe(false);      // lapsed reservation: outcome_unknown
    Object.assign(w.run(), { pending_page_index: null, pending_granted: null, uncertain_page_index: 0 });
    expect(mayHandOffAutomatically(w.run() as never, NOW.getTime())).toBe(false);      // recorded uncertain page
    const before = w.rpc.calls.length;
    expect(await w.submit()).toMatchObject({ outcome: 'existing_run', runId, engine: 'extension' });
    expect(w.rpc.calls.slice(before)).not.toContain('salesnav_run_select_engine');
    Object.assign(w.run(), { uncertain_page_index: null });
    expect(mayHandOffAutomatically(w.run() as never, NOW.getTime())).toBe(true);
  });
});
