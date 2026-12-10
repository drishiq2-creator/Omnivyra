/**
 * W1 (integration, 2026-11-29): controlTowerWiring.ts wires the production ports of the other agents.
 *   entitlement   C's decideSalesNavRunEntitlement (units 0) behind B's EntitlementPort;
 *   extension     D's sessionAvailability.eligibilityFor - the ONLY extension-engine input (register D -> B);
 *   rpa           D's playwrightEligibilityFor: A's worker reader + tenant session + the RPA login block.
 * Failing control: the pre-W1 controlTowerWiring.ts (ENTITLEMENT_NOT_WIRED, no availability, WORKER_RUNTIME_NOT_WIRED)
 * -> every test in the first two describes fails (C never asked; D never asked; the stand-in reads presence instead).
 * The legal gate and governance are stubbed OPEN only inside this file (SALESNAV_*_LEGAL_CLEARED is never set).
 */
jest.mock('../../services/entitlement/entitlementDecision', () => {
  const actual = jest.requireActual('../../services/entitlement/entitlementDecision');
  return { ...actual, decideSalesNavRunEntitlement: jest.fn(async () => ({ decision: 'unavailable', reason: 'unset' })) };
});
jest.mock('../../services/sessionAvailability/sessionAvailability', () => {
  const actual = jest.requireActual('../../services/sessionAvailability/sessionAvailability');
  return { ...actual, eligibilityFor: jest.fn(async () => ({ eligible: false, reason: 'no_live_session', sessions: 0 })) };
});

import * as entitlement from '../../services/entitlement/entitlementDecision';
import * as availability from '../../services/sessionAvailability/sessionAvailability';
import {
  CONTROL_TOWER_ENTITLEMENT, controlTowerAvailability, controlTowerEngineDeps,
} from '../../services/automationControlPlane/controlTowerWiring';
import { submitSalesNavExtraction, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';

const decideRun = entitlement.decideSalesNavRunEntitlement as unknown as jest.Mock;
const extEligibility = availability.eligibilityFor as unknown as jest.Mock;

const ORG = '00000000-0000-4000-8000-0000000000e1';
const USER = 'user-w1';
const M1 = 'ACoAAAw1Member000001';
const RUN = '00000000-0000-4000-8000-0000000000f1';
const LIST = 'https://www.linkedin.com/sales/lists/people/4242';
const NOW = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN = async () => ({ allowed: true, reason: 'cleared' });

beforeEach(() => {
  decideRun.mockReset().mockResolvedValue({ decision: 'unavailable', reason: 'unset' });
  extEligibility.mockReset().mockResolvedValue({ eligible: false, reason: 'no_live_session', sessions: 0 });
});

async function world() {
  const db = fakeDb();
  const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
  const store = { table: db.table, rpc: leaseRpc(db, quota as never, () => NOW) as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  // the PRODUCTION wiring, with only the legal gate + governance opened (both are not under test here)
  const deps: EngineSelectionDeps = { ...controlTowerEngineDeps(), gate: OPEN, governance: OPEN, store, emit: async () => undefined };
  return { db, deps, runs: () => db.t.salesnav_extraction_runs };
}
const submit = (deps: EngineSelectionDeps) => submitSalesNavExtraction({
  v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, provider: 'linkedin_sales_navigator', url: LIST,
  workflow: null, idempotencyKey: null, requestedPolicy: 'unattended',
}, deps);

describe('W1 entitlement: C decides every new Control Tower run', () => {
  const req = { organizationId: ORG, resource: 'automation_executions' as const, requestKey: `salesnav_run:${RUN}` as const, units: 0 as const };

  it.each(['allowed', 'quota_exceeded', 'unavailable'] as const)('C answers %s -> the port answers the same, keyed by the run id', async (d) => {
    decideRun.mockResolvedValue({ decision: d });
    expect(await controlTowerEngineDeps().entitlement!.decide(req)).toMatchObject({ decision: d });
    expect(decideRun).toHaveBeenCalledWith({ organizationId: ORG, runId: RUN });
  });

  it('a malformed key / resource / units never reaches C and is unavailable (fail closed)', async () => {
    for (const bad of [
      { ...req, requestKey: 'community_ai_action:x' }, { ...req, resource: 'other' }, { ...req, units: 1 },
    ]) expect(await CONTROL_TOWER_ENTITLEMENT.decide(bad as never)).toEqual({ decision: 'unavailable' });
    expect(decideRun).not.toHaveBeenCalled();
  });

  it('end to end: C allowed + D eligible -> engine selected; C unavailable -> refused, no run created', async () => {
    extEligibility.mockResolvedValue({ eligible: true, userId: USER, session: {} });
    decideRun.mockResolvedValue({ decision: 'allowed' });
    const ok = await world();
    expect(await submit(ok.deps)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    expect(decideRun).toHaveBeenCalledTimes(1);
    decideRun.mockResolvedValue({ decision: 'unavailable' });
    const no = await world();
    expect(await submit(no.deps)).toMatchObject({ outcome: 'refused', reason: 'entitlement_unavailable', retryable: true });
    expect(no.runs() ?? []).toHaveLength(0);
  });
});

describe('W1 availability: the extension engine is decided by D\'s eligibilityFor', () => {
  beforeEach(() => decideRun.mockResolvedValue({ decision: 'allowed' }));

  it('D eligible -> extension, asked for (company, the bound member, the request mode)', async () => {
    extEligibility.mockResolvedValue({ eligible: true, userId: USER, session: {} });
    const w = await world();
    expect(await submit(w.deps)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    expect(extEligibility).toHaveBeenCalledWith({ organizationId: ORG, memberId: M1, userId: USER, mode: 'unattended' }, expect.anything());   // P0-5
  });

  it('D ineligible (a D-only reason) -> its reason in the detail; Playwright answers its next refusal (C11: the login block no longer answers first)', async () => {
    extEligibility.mockResolvedValue({ eligible: false, reason: 'token_expiring', sessions: 1 });
    const w = await world();
    const r = await submit(w.deps);
    expect(r).toMatchObject({ outcome: 'customer_intervention_required' });
    expect((r as { detail: string }).detail).toBe('extension:token_expiring,playwright:worker_unreadable');
  });
});

describe('W1 availability: the Playwright engine is D\'s composition of A\'s worker reader', () => {
  const sessionsOk = { forMember: jest.fn(async () => ({ eligible: true as const, sessionRef: 'rpa_sessions:linkedin:m' })) };
  const read = (deps: Parameters<typeof controlTowerAvailability>[0]) =>
    controlTowerAvailability(deps).rpa!.eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'unattended' });

  it('worker available + tenant session eligible + login allowed (test only) -> eligible', async () => {
    expect(await read({ worker: { available: async () => true }, sessions: sessionsOk, rpaLoginDisabled: false })).toEqual({ eligible: true });
  });
  it('controls: no worker -> worker_unavailable; unreadable worker -> worker_unreadable; login disabled -> rpa_login_disabled', async () => {
    expect(await read({ worker: { available: async () => false }, sessions: sessionsOk, rpaLoginDisabled: false }))
      .toEqual({ eligible: false, reason: 'worker_unavailable' });
    expect(await read({ worker: { available: async () => 'unreadable' }, sessions: sessionsOk, rpaLoginDisabled: false }))
      .toEqual({ eligible: false, reason: 'worker_unreadable' });
    expect(await read({ worker: { available: async () => true }, sessions: sessionsOk, rpaLoginDisabled: true }))
      .toEqual({ eligible: false, reason: 'rpa_login_disabled' });
    // C11: the production default no longer blocks a server-sign-in session
    expect(await read({ worker: { available: async () => true }, sessions: sessionsOk })).toEqual({ eligible: true });
  });
  it('an unreadable heartbeat store never decides Playwright (it reads no extension heartbeat)', async () => {
    const broken = rowsTable([], { fail: true });
    expect(await read({ table: broken.table, worker: { available: async () => true }, sessions: sessionsOk, rpaLoginDisabled: false }))
      .toEqual({ eligible: true });
    expect(broken.calls).toHaveLength(0);
  });
  it('the production worker port is A\'s reader: a worker_health read with no fresh healthy row -> not eligible', async () => {
    const { workerHealthRuntimeAvailability } = await import('../../services/workerDispatch/workerRuntimeAvailability');
    const empty = rowsTable([]);
    expect(await read({ worker: workerHealthRuntimeAvailability({ table: empty.table, now: () => NOW }), sessions: sessionsOk, rpaLoginDisabled: false }))
      .toEqual({ eligible: false, reason: 'worker_unavailable' });
  });
});
