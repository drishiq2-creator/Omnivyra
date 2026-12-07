/**
 * Agent E task 1 - the Control Tower's production ports and defaults (synthetic; nothing enabled):
 *   - the DEFAULT governance is TPIG's own step (governanceTpig.tpigSalesNavGovernance), so it still refuses while
 *     TPIG is 'off' (the real assertion, env unset) and passes only on a real allowed TPIG decision - after which
 *     (round 32) the ACCOUNT gate applies (accountEligibilityGate.ts; no verified subscription = closed);
 *   - the DEFAULT sessions port is THE rpa_sessions implementation (read through the same store seam), answering
 *     'login_disabled' while owner decision #17 holds;
 *   - the execution policy is an input: missing mode = UNATTENDED (a proven-fresh heartbeat only), the customer's own
 *     POST passes 'interactive' and nothing can override it;
 *   - controlTowerEngineDeps wires governance / sessions / worker / D's availability / C's entitlement (W1; the
 *     Playwright engine stays ineligible: RPA login disabled, and no dispatcher publishes a worker row).
 * The legal gate is stubbed OPEN only inside this file (SALESNAV_*_LEGAL_CLEARED is never set).
 */
import * as tpigGov from '../../services/tpig/governanceService';

// G C-2 (round 32): the account gate's membership read is MOCKED (no live tenant-guard call in this file)
jest.mock('../../services/extensionMembershipService', () => ({ checkExtensionMembership: async () => ({ ok: true }) }));
jest.mock('../../services/tpig/governanceService', () => {
  const actual = jest.requireActual('../../services/tpig/governanceService');
  return { ...actual, assertIntegrationAgreement: jest.fn((...a: unknown[]) => actual.assertIntegrationAgreement(...a)) };
});

import {
  evaluateEngineEligibility, submitSalesNavExtraction, WORKER_RUNTIME_NOT_WIRED, type EngineSelectionDeps,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../../services/rpaWorker/tenantSessionEligibility';
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';

const ORG = 'org-wire';
const USER = 'user-wire';
const M1 = 'ACoAAAwireMember0001';
const LIST = 'https://www.linkedin.com/sales/lists/people/777';
const NOW = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const assertMock = tpigGov.assertIntegrationAgreement as unknown as jest.Mock;

async function baseWorld(over: Partial<EngineSelectionDeps> = {}) {
  const db = fakeDb();
  const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const rpaSessions = rowsTable([]);
  const table = (n: string) => (n === 'rpa_sessions' ? rpaSessions.table(n) : db.table(n));
  const store = { table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const presence = { liveSessions: jest.fn(async () => [{ userId: USER, product: 'salesnav' as string | null, lastSeenAt: undefined as string | undefined }]) };
  // phase 3: C's entitlement stubbed ALLOWED (unit only; the production default is ENTITLEMENT_NOT_WIRED = unavailable)
  const deps: EngineSelectionDeps = { gate: OPEN, presence, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined, ...over };
  return { db, store, presence, deps, rpaSessions, runs: () => db.t.salesnav_extraction_runs };
}
/**
 * Phase 3: the policy is the REQUEST's (ExtractionSubmission.requestedPolicy). These cases keep their old meaning by
 * mapping the deps' legacy `executionMode` onto the request: exactly 'interactive' -> interactive, else unattended.
 */
const submit = (deps: EngineSelectionDeps) => submitSalesNavExtraction({
  v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, provider: 'linkedin_sales_navigator', url: LIST, workflow: null,
  idempotencyKey: null, requestedPolicy: deps.executionMode === 'interactive' ? 'interactive' : 'unattended',
}, deps);

const savedEnv = process.env.TPIG_ENFORCEMENT_MODE;
beforeEach(() => { delete process.env.TPIG_ENFORCEMENT_MODE; assertMock.mockClear(); });
afterAll(() => { if (savedEnv === undefined) delete process.env.TPIG_ENFORCEMENT_MODE; else process.env.TPIG_ENFORCEMENT_MODE = savedEnv; });

describe('the default governance is TPIG\'s step (governanceTpig.ts), not a stand-in', () => {
  it('TPIG off (its default; the REAL assertion, env unset): every engine refused tpig_agreement:not_evaluated, no run', async () => {
    const w = await baseWorld({ executionMode: 'interactive' });
    expect(await submit(w.deps)).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false,
      gates: { extension: 'tpig_agreement:not_evaluated', rpa: 'tpig_agreement:not_evaluated' } });
    expect(assertMock).toHaveBeenCalled();            // TPIG itself was asked (a stand-in would never call it)
    expect(w.runs()).toHaveLength(0);
  });
  it('a REAL allowed TPIG decision (observe, accepted) passes TPIG; round 32: the default then applies the ACCOUNT gate (closed: no verified subscription)', async () => {
    assertMock.mockImplementation(async (req: { providerKey: string }) => ({ mode: 'observe', decision: { providerKey: req.providerKey, allowed: true, state: 'accepted' } }));
    const w = await baseWorld({ executionMode: 'interactive' });
    // TPIG allowed it (a stand-in never asks TPIG); the round-32 account gate follows and fails closed
    const r = await submit(w.deps);
    expect(r).toMatchObject({ outcome: 'refused', reason: 'gate_closed' });
    // the EXACT decided reason (G C-2): the binding is read through the run's store (fakeDb), membership is mocked
    expect((r as { gates: Record<string, string> }).gates).toEqual({
      extension: 'account_eligibility:subscription_unverified', rpa: 'account_eligibility:subscription_unverified',
    });
    expect(assertMock).toHaveBeenCalled();
    // control: TPIG's step composed with an ELIGIBLE account (synthetic verifier, authorised in this test only) selects
    const gov = withAccountEligibility(tpigSalesNavGovernance(), {
      membership: async () => 'active', store: w.store, subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'verified', mechanism: 't', verifiedAt: '2026-11-28T11:00:00Z' }) },
      authorisedMechanisms: ['t'], now: () => NOW,
    });
    expect(await submit({ ...w.deps, governance: gov })).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    assertMock.mockReset();
    assertMock.mockImplementation((...a: unknown[]) => jest.requireActual('../../services/tpig/governanceService').assertIntegrationAgreement(...a));
  });
  it('a TPIG decision for ANOTHER provider, or enforce-unreadable, stays closed; the gate refusal wins without asking TPIG', async () => {
    assertMock.mockImplementationOnce(async () => ({ mode: 'observe', decision: { providerKey: 'apollo:apollo', allowed: true, state: 'accepted' } }))
      .mockImplementationOnce(async () => ({ mode: 'observe', decision: { providerKey: 'apollo:apollo', allowed: true, state: 'accepted' } }));
    const w = await baseWorld({ executionMode: 'interactive' });
    expect(await submit(w.deps)).toMatchObject({ outcome: 'refused', reason: 'gate_closed' });
    assertMock.mockClear();
    const closedGate = await baseWorld({ executionMode: 'interactive', gate: async () => ({ allowed: false, reason: 'legal_not_cleared' }) });
    expect(await submit(closedGate.deps)).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'legal_not_cleared', rpa: 'legal_not_cleared' } });
    expect(assertMock).not.toHaveBeenCalled();
  });
});

const GATES = { extension: { allowed: false, reason: 'tenant_flag_off:x' }, rpa: { allowed: true, reason: 'cleared' } };

describe('the default sessions port is THE rpa_sessions implementation', () => {
  it('block lifted (test only) + worker available + no row in rpa_sessions -> playwright:session_no_session (was session_unavailable)', async () => {
    const w = await baseWorld();
    const out = await evaluateEngineEligibility(ctx, M1, GATES, { ...w.deps, rpaLoginDisabled: false, worker: { available: async () => true } });
    expect(out).toMatchObject({ engine: null, detail: 'extension:tenant_flag_off:x,playwright:session_no_session' });
    // the read was tenant + platform + member scoped
    expect(w.rpaSessions.calls[0].filters).toEqual(['eq:organization_id', 'eq:platform', 'eq:provider_account_id']);
  });
  it('control: an unreadable rpa_sessions -> session_unreadable (never "no session")', async () => {
    const w = await baseWorld();
    const broken = rowsTable([], { fail: true });
    const store = { ...w.store, table: (n: string) => (n === 'rpa_sessions' ? broken.table(n) : w.store.table(n)) };
    const out = await evaluateEngineEligibility(ctx, M1, GATES, { ...w.deps, store, rpaLoginDisabled: false, worker: { available: async () => true } });
    expect(out.detail).toBe('extension:tenant_flag_off:x,playwright:session_unreadable');
  });
  it('C11: the production instance no longer answers login_disabled; it still refuses without a run user, before any read', async () => {
    expect(await RPA_TENANT_SESSION_ELIGIBILITY.forMember({ organizationId: ORG, memberId: M1 })).toEqual({ eligible: false, reason: 'no_session', detail: 'user_missing' });
  });
});

const ALLOW_TPIG = (async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g) as never;

describe('the execution policy is an input: missing = unattended', () => {
  const world = (over: Partial<EngineSelectionDeps> = {}) => baseWorld({ governance: ALLOW_TPIG, ...over });
  const at = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
  it('no executionMode + a session WITHOUT a stated heartbeat -> not the extension (unattended needs proof)', async () => {
    const w = await world();
    expect(await submit(w.deps)).toMatchObject({ outcome: 'customer_intervention_required', detail: expect.stringContaining('extension:no_live_session') });
  });
  it('control: the same session, executionMode interactive -> the extension', async () => {
    const w = await world({ executionMode: 'interactive' });
    expect(await submit(w.deps)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
  });
  it('unattended: a heartbeat 30 s old -> the extension; 300 s old -> not', async () => {
    const fresh = await world();
    fresh.presence.liveSessions.mockResolvedValue([{ userId: USER, product: 'salesnav', lastSeenAt: at(30) }]);
    expect(await submit(fresh.deps)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    const stale = await world({ executionMode: 'scheduled' });
    stale.presence.liveSessions.mockResolvedValue([{ userId: USER, product: 'salesnav', lastSeenAt: at(300) }]);
    expect(await submit(stale.deps)).toMatchObject({ outcome: 'customer_intervention_required' });
  });
});

function call(body: unknown) {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query: { companyId: ORG }, body } as any, res };
}

describe('the customer\'s POST is interactive, and nothing overrides it', () => {
  it('the route builds the request with policy interactive and source manual; the body cannot set either', async () => {
    const seen: Array<{ requestedPolicy: string; source: string }> = [];
    const submitSpy = (async (r: { requestedPolicy: string; source: string }) => { seen.push(r); return { outcome: 'refused', reason: 'store_unreadable', retryable: true }; }) as never;
    const c = call({ url: LIST, executionMode: 'unattended', requestedPolicy: 'unattended', source: 'workflow' });
    await submitExtractionHandler(c.req, c.res, {
      requireTenant: (async () => ({ userId: USER })) as never, legalCleared: () => true, submit: submitSpy,
      engine: { executionMode: 'unattended' }, emit: async () => undefined,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ requestedPolicy: 'interactive', source: 'manual' });
  });
  it('legal stop (REAL switch, unset): 403 before submit is called', async () => {
    const saved = { e: process.env.SALESNAV_EXTENSION_LEGAL_CLEARED, r: process.env.SALESNAV_RPA_LEGAL_CLEARED };
    delete process.env.SALESNAV_EXTENSION_LEGAL_CLEARED; delete process.env.SALESNAV_RPA_LEGAL_CLEARED;
    const submitSpy = jest.fn();
    const c = call({ url: LIST });
    await submitExtractionHandler(c.req, c.res, { requireTenant: (async () => ({ userId: USER })) as never, submit: submitSpy as never, emit: async () => undefined });
    expect(c.res._status).toBe(403);
    expect(c.res._json).toMatchObject({ reason: 'legal_not_cleared' });
    expect(submitSpy).not.toHaveBeenCalled();
    if (saved.e !== undefined) process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = saved.e;
    if (saved.r !== undefined) process.env.SALESNAV_RPA_LEGAL_CLEARED = saved.r;
  });
});

describe('controlTowerEngineDeps: the production ports', () => {
  it('governance, sessions, worker, availability and entitlement are wired (an empty object meant every stand-in)', () => {
    const d = controlTowerEngineDeps();
    expect(typeof d.governance).toBe('function');
    expect(d.sessions).toBe(RPA_TENANT_SESSION_ELIGIBILITY);
    // W1 (integration): A's worker reader (not the NOT_WIRED constant), D's read per engine, C's entitlement
    expect(d.worker).not.toBe(WORKER_RUNTIME_NOT_WIRED);
    expect(typeof d.worker?.available).toBe('function');
    expect(typeof d.availability?.extension?.eligibilityFor).toBe('function');
    expect(typeof d.availability?.rpa?.eligibilityFor).toBe('function');
    expect(d.executionMode).toBeUndefined();
    expect(typeof d.entitlement?.decide).toBe('function');
  });
  it('the Playwright engine is NOT eligible in production defaults (C11: no live worker heartbeat is readable here - never eligible)', async () => {
    const d = controlTowerEngineDeps();
    expect(await d.availability!.rpa!.eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'unattended' }))
      .toMatchObject({ eligible: false });
  });
});

describe('G-FLOW N-11: with the login block lifted, Playwright is gated by the worker - pinned exactly', () => {
  it('no fresh worker heartbeat -> worker_unavailable even with an eligible session; CONTROL: a live worker -> eligible', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { controlTowerAvailability } = require('../../services/automationControlPlane/controlTowerWiring');
    const sessions = { forMember: async () => ({ eligible: true as const, sessionRef: 'rpa_sessions:linkedin:m' }) };
    const read = (available: boolean) => controlTowerAvailability({ worker: { available: async () => available }, sessions }).rpa!
      .eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'unattended' });
    expect(await read(false)).toEqual({ eligible: false, reason: 'worker_unavailable' });
    expect(await read(true)).toEqual({ eligible: true });
  });
});
