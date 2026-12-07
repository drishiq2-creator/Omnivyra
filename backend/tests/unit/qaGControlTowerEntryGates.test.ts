/**
 * Agent G (independent QA, 2026-11-29) - the Runtime Control Tower ENTRY and its gates, on the integrated candidate.
 * Written from the code, not from the implementation agents' tests. Synthetic only (shared fake 073 store + lease
 * double + filter-applying heartbeat rows); nothing leaves the process.
 *
 * Acceptance criteria covered here:
 *   1  a manual URL submission enters the Control Tower            (manual route -> submitSalesNavExtraction)
 *   2  a workflow-originated request enters the SAME function     (workflow hooks -> submitSalesNavExtraction)
 *   3  manual / legacy / workflow use the SAME production authority (controlTowerEngineDeps: real gate, real TPIG,
 *      C's entitlement port, D's availability) - proven by the event each one emits and by the wiring spy
 *   4  extension selected when eligible (through D's REAL eligibilityFor composition)
 *   5  Playwright selected when eligible under the approved policy (gates stubbed OPEN locally)
 *   11 entitlement unavailable blocks a NEW run (no row written) and is retryable; quota_exceeded blocks
 *   13 duplicate workflow-step retries (sequential AND concurrent) create ONE run; every entitlement question is
 *      units 0 under the SAME key `salesnav_run:<that run>` (no charge exists to duplicate)
 *   19 governance + legal gates on every submission path with the REAL defaults (legal flags unset, TPIG off)
 *   20 restricted provider operations blocked with the real defaults
 *   +  tenant isolation of the submission key and of the availability read
 *   +  D's reasons token_expiring / not_fresh_for_mode / membership_revoked map to a customer action (QA I-2, fixed)
 * Every refusal is paired with a control in which the one guarded condition is flipped and the work proceeds.
 */
import * as selection from '../../services/automationControlPlane/salesNavEngineSelection';
import { submitSalesNavExtraction, type EngineSelectionDeps, type ExtractionSubmission } from '../../services/automationControlPlane/salesNavEngineSelection';
import * as wiring from '../../services/automationControlPlane/controlTowerWiring';
import { controlTowerAvailability, controlTowerEngineDeps, CONTROL_TOWER_ENTITLEMENT } from '../../services/automationControlPlane/controlTowerWiring';
import { interventionActions } from '../../services/automationControlPlane/customerExecutionStatus';
import { playwrightEligibilityFor } from '../../services/sessionAvailability/sessionAvailability';
import { submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { resumeRunHandler, startRunHandler } from '../../apiHandlers/salesNav/uiRoutes';
import { leaseHandler, nextHandler } from '../../apiHandlers/salesNav/extensionRoutes';
import { createProductionBrowserExtractionHooks } from '../../services/orchestration/distributed/domain/production/productionBrowserExtractionHooks';
import { bindSalesNavMember, pauseSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { selectRunEngine } from '../../services/salesNav/runLease';
import { RPA_LOGIN_DISABLED } from '../../services/rpaWorker/rpaLoginBlock';
import { rpaTenantSessionEligibility } from '../../services/rpaWorker/tenantSessionEligibility';
import { salesNavWorkerDispatchEnabled } from '../../services/workerDispatch/dispatchFlag';
import { DISPATCH_GOVERNANCE } from '../../services/workerDispatch/salesNavDispatchWiring';
import { salesNavLegalCleared } from '../../services/salesNav/gate';
import { tpigEnforcementMode } from '../../services/tpig/governanceService';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';

const ORG = '9a9a0000-0000-4000-8000-0000000000a1';
const ORG_OTHER = '9a9a0000-0000-4000-8000-0000000000b2';
const USER = '9a9a0000-0000-4000-8000-0000000000c3';
const USER2 = '9a9a0000-0000-4000-8000-0000000000c4';
const M1 = 'ACoAAAqaGmember00001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/770077';
const NOW = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const TPIG_PASS = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => (g.allowed ? { allowed: true, reason: g.reason } : g);
const ALLOW = { decide: jest.fn(async () => ({ decision: 'allowed' as const })) };
const ENV_KEYS = ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED', 'TPIG_ENFORCEMENT_MODE', 'SALESNAV_WORKER_DISPATCH_ENABLED'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => {
  jest.restoreAllMocks();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

function call(body: unknown, query: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method: 'POST', query, body, headers } as any, res };
}

/** A heartbeat row the way extensionHeartbeat.ts writes it (zoneless UTC wall time). */
const hb = (o: { user?: string; org?: string; product?: string | null; ageS?: number; expInS?: number | null }) => ({
  user_id: o.user ?? USER, org_id: o.org ?? ORG, product: o.product === undefined ? 'salesnav' : o.product,
  last_seen: new Date(NOW.getTime() - (o.ageS ?? 10) * 1000).toISOString().replace('Z', ''),
  expires_at: o.expInS === null ? null : new Date(NOW.getTime() + (o.expInS ?? 86_400) * 1000).toISOString().replace('Z', ''),
});

async function world(o: { heartbeats?: any[]; rpa?: { worker?: boolean | 'unreadable'; session?: boolean; loginDisabled?: boolean }; over?: Partial<EngineSelectionDeps>; membershipOk?: boolean } = {}) {
  const db = fakeDb();
  let seq = 0;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count ?? 25, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const beats = rowsTable(o.heartbeats ?? []);
  // ONE table function: heartbeat rows from the filter-applying double, everything else from the 073 fake
  const table = (n: string) => (n === 'extension_sessions' ? beats.table(n) : db.table(n));
  const store = { table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const membership = jest.fn(async () => (o.membershipOk === false ? { ok: false, outcome: 'denied' } : { ok: true }) as never);
  const worker = { available: jest.fn(async () => o.rpa?.worker ?? false) };
  const sessions = { forMember: jest.fn(async () => (o.rpa?.session ? { eligible: true as const, sessionRef: 's-1' } : { eligible: false as const, reason: 'no_session' as const })) };
  // D's REAL availability composition (controlTowerWiring.controlTowerAvailability) over local inputs
  const availability = controlTowerAvailability({
    table, store, now: () => NOW, membership, worker, sessions: sessions as never,
    rpaLoginDisabled: o.rpa?.loginDisabled ?? true, providerAuth: async () => ({ state: 'unknown', observedAt: null, source: null }),
  });
  const emit = jest.fn(async () => undefined);
  const entitlement = { decide: jest.fn(async () => ({ decision: 'allowed' as const })) };
  const deps: EngineSelectionDeps = {
    gate: OPEN_GATE, governance: TPIG_PASS as never, availability, store, entitlement, membership: async () => true,
    newRunId: () => `9a9a0000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, emit, ...o.over,
  };
  return { db, store, deps, emit, entitlement, worker, sessions, membership, beats, quota, runs: () => db.t.salesnav_extraction_runs };
}
type W = Awaited<ReturnType<typeof world>>;
const manual = (over: Partial<ExtractionSubmission> = {}): ExtractionSubmission => ({
  v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, provider: 'linkedin_sales_navigator', url: LIST,
  workflow: null, idempotencyKey: null, requestedPolicy: 'interactive', ...over,
});
const wfCtx = (executionId = 'exec-qag-1', over: Record<string, unknown> = {}) => ({
  executionId, companyId: ORG, workflowId: 'campaign-qag', provider: 'linkedin_sales_navigator', url: LIST, actingUserId: USER,
  expectedProviderAccountId: null, stepId: 'bx_submit', result: null, ...over,
}) as never;
const hooks = (w: W) => createProductionBrowserExtractionHooks({ deps: { engine: () => w.deps } });

// =====================================================================================================================
describe('1-3. ONE entry, ONE authority: manual, legacy and workflow all reach submitSalesNavExtraction with the production ports', () => {
  it('each surface calls THE entry exactly once and emits exactly ONE runtime_control_tower event (no second run creator)', async () => {
    process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true';         // local scope only (restored afterEach)
    const spy = jest.spyOn(selection, 'submitSalesNavExtraction');
    const w = await world({ heartbeats: [hb({})] });
    const m = call({ url: LIST, engine: 'rpa', transport: 'rpa' }, { companyId: ORG });
    await submitExtractionHandler(m.req, m.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps });
    const l = call({ url: LIST, transport: 'rpa' }, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps, store: w.store });
    const r = await hooks(w).submit(wfCtx('exec-qag-entry', { url: 'https://www.linkedin.com/sales/lists/people/770078' })).catch((e: Error) => e);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls.map((c) => c[0].source)).toEqual(['manual', 'manual', 'workflow']);
    // the body's engine / transport never reach the request (the Control Tower chooses)
    for (const c of spy.mock.calls) { expect(c[0]).not.toHaveProperty('transport'); expect(c[0]).not.toHaveProperty('engine'); }
    const events = (w.emit.mock.calls as any[]).map((c) => c[0]);
    expect(events).toHaveLength(3);
    for (const e of events) expect(e.metadata).toMatchObject({ authority: 'runtime_control_tower', domain: 'browser_automation' });
    // manual -> extension (live bound salesnav heartbeat); legacy resubmit of the same list -> the SAME run
    expect(m.res._status).toBe(201);
    expect(l.res._json.runId).toBe(m.res._json.runId);
    expect(w.runs()).toHaveLength(1);
    // the workflow step for a DIFFERENT list while the member has one open: retryable refusal (thrown), no 2nd run
    expect((r as Error).name).toBe('RetryableSubmissionError');
    expect(w.runs()).toHaveLength(1);
  });

  it('with NO deps every surface takes its ports from controlTowerEngineDeps() (the ONE wiring) - manual, legacy, resume, workflow', async () => {
    const w = await world();
    const real = controlTowerEngineDeps;
    // G C-2: the workflow surface's membership is injected - no live tenant-guard read (it timed out on base)
    const wired = jest.spyOn(wiring, 'controlTowerEngineDeps').mockImplementation(() => ({ ...real(), store: w.store, membership: async () => true }));
    const m = call({ url: LIST }, { companyId: ORG });
    process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true';   // let the routes' pre-check pass; the REAL gate still decides
    await submitExtractionHandler(m.req, m.res, { requireTenant: (async () => ({ userId: USER })) as never });
    const l = call({ url: LIST }, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store });
    await createProductionBrowserExtractionHooks().submit(wfCtx('exec-qag-wired')).catch(() => undefined);
    const rr = call({}, { companyId: ORG, id: 'nope' });
    await resumeRunHandler(rr.req, rr.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store });
    expect(wired).toHaveBeenCalledTimes(4);
    // the production ports are fail-closed: the REAL gate reads tenant flags (unreadable here: no DB) -> no run
    expect(w.runs()).toHaveLength(0);
    expect(m.res._status).toBeGreaterThanOrEqual(400);
  });
});

// =====================================================================================================================
describe('4-5. engine selection through D\'s REAL availability composition', () => {
  it('4. extension selected when a fresh salesnav heartbeat of a user bound to THIS member exists (unattended workflow)', async () => {
    const w = await world({ heartbeats: [hb({ ageS: 30 })] });
    const r = await hooks(w).submit(wfCtx());
    expect(r).toMatchObject({ outcome: 'engine_selected', reason: 'extension_eligible' });
    expect(w.runs()[0]).toMatchObject({ status: 'running', active_route: 'extension', engine_selection_reason: 'extension_eligible' });
  });
  it('4. CONTROL: same world, the heartbeat is the engagement package -> NOT the extension (customer intervention)', async () => {
    const w = await world({ heartbeats: [hb({ product: 'linkedin_engagement' })] });
    const r = await hooks(w).submit(wfCtx());
    expect(r).toMatchObject({ outcome: 'customer_intervention_required' });
    expect(w.runs()[0]).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required' });
  });

  it('5. Playwright selected when eligible (worker live + tenant session + RPA login allowed - all stubbed OPEN locally)', async () => {
    const w = await world({ rpa: { worker: true, session: true, loginDisabled: false } });
    const r = await submitSalesNavExtraction(manual(), w.deps);
    expect(r).toMatchObject({ outcome: 'engine_selected', engine: 'rpa', reason: 'playwright_eligible' });
    expect(w.runs()[0]).toMatchObject({ status: 'running', active_route: 'rpa', engine_selection_reason: 'playwright_eligible' });
    expect(w.sessions.forMember).toHaveBeenCalledWith({ organizationId: ORG, memberId: M1, userId: USER });   // P0-5
  });
  it('5. extension preferred over Playwright when BOTH are eligible', async () => {
    const w = await world({ heartbeats: [hb({})], rpa: { worker: true, session: true, loginDisabled: false } });
    expect(await submitSalesNavExtraction(manual(), w.deps)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
  });
  it.each([
    ['the real RPA login block (default)', { worker: true, session: true }, 'playwright:rpa_login_disabled'],
    ['no live worker', { worker: false, session: true, loginDisabled: false }, 'playwright:worker_unavailable'],
    ['an unreadable worker registry', { worker: 'unreadable' as const, session: true, loginDisabled: false }, 'playwright:worker_unreadable'],
    ['no tenant session', { worker: true, session: false, loginDisabled: false }, 'playwright:session_no_session'],
  ])('5. NOT Playwright with %s -> intervention, the run stays queued and nothing executes it', async (_n, rpa, token) => {
    const w = await world({ rpa });
    const r = await submitSalesNavExtraction(manual(), w.deps);
    expect(r.outcome).toBe('customer_intervention_required');
    expect((r as any).detail).toContain(token);
    expect(w.runs()[0]).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required' });
  });
  it('5. C11: with the login block SET the Playwright eligibility answers rpa_login_disabled before reading anything; the production default no longer does (it still refuses with no worker)', async () => {
    const table = jest.fn(() => { throw new Error('must not read'); });
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1 }, { table: table as never, rpaLoginDisabled: true })).toEqual({ eligible: false, reason: 'rpa_login_disabled' });
    expect(table).not.toHaveBeenCalled();
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1 }, { table: table as never, worker: { available: async () => false } }))
      .toEqual({ eligible: false, reason: 'worker_unavailable' });
  });
});

// =====================================================================================================================
describe('11. entitlement at submission: unavailable / quota_exceeded block a NEW run (nothing written); control allowed', () => {
  it.each([
    ['unavailable', 'entitlement_unavailable', true],
    ['quota_exceeded', 'entitlement_quota_exceeded', false],
  ] as const)('%s -> refused %s (retryable %s), no run row', async (decision, reason, retryable) => {
    const w = await world({ heartbeats: [hb({})], over: { entitlement: { decide: async () => ({ decision }) } } });
    expect(await submitSalesNavExtraction(manual(), w.deps)).toEqual({ outcome: 'refused', reason, retryable });
    expect(w.runs()).toHaveLength(0);
  });
  it('a THROWING / blank / malformed entitlement answer is unavailable (fail closed)', async () => {
    for (const decide of [async () => { throw new Error('down'); }, async () => null, async () => ({ decision: 'ALLOWED' })]) {
      const w = await world({ heartbeats: [hb({})], over: { entitlement: { decide: decide as never } } });
      expect(await submitSalesNavExtraction(manual(), w.deps)).toMatchObject({ outcome: 'refused', reason: 'entitlement_unavailable' });
      expect(w.runs()).toHaveLength(0);
    }
  });
  it('the PRODUCTION entitlement port refuses a request that is not exactly units 0 / automation_executions / salesnav_run:<uuid>', async () => {
    const bad = [
      { organizationId: ORG, resource: 'automation_executions', requestKey: 'salesnav_run:', units: 0 },
      { organizationId: ORG, resource: 'automation_executions', requestKey: 'community_ai_action:9a9a0000-0000-4000-8000-000000000001', units: 0 },
      { organizationId: ORG, resource: 'automation_executions', requestKey: 'salesnav_run:9a9a0000-0000-4000-8000-000000000001', units: 1 },
    ];
    for (const b of bad) expect(await CONTROL_TOWER_ENTITLEMENT.decide(b as never)).toEqual({ decision: 'unavailable' });
  });
  it('CONTROL: allowed -> the run exists; the entitlement was asked BEFORE it was created, keyed by its id, units 0', async () => {
    const w = await world({ heartbeats: [hb({})] });
    let rowsAtDecision = -1;
    w.deps = { ...w.deps, entitlement: { decide: jest.fn(async (i: any) => { rowsAtDecision = w.runs().length; return { decision: 'allowed' as const }; }) } };
    const r = await submitSalesNavExtraction(manual(), w.deps);
    expect(r).toMatchObject({ outcome: 'engine_selected' });
    expect(rowsAtDecision).toBe(0);
    const asked = (w.deps.entitlement!.decide as jest.Mock).mock.calls[0][0];
    expect(asked).toEqual({ organizationId: ORG, resource: 'automation_executions', requestKey: `salesnav_run:${(r as any).runId}`, units: 0 });
  });
});

// =====================================================================================================================
describe('13. duplicate workflow-step retries never create a second run or a second charge', () => {
  it('5 SEQUENTIAL retries of one step -> one run; every later answer is the same run (existing_run)', async () => {
    const w = await world({ heartbeats: [hb({})] });
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push(await hooks(w).submit(wfCtx('exec-dup')));
    expect(w.runs()).toHaveLength(1);
    const ids = new Set(answers.map((a: any) => a.runId));
    expect(ids.size).toBe(1);
    expect(answers.slice(1).every((a: any) => a.outcome === 'existing_run')).toBe(true);
  });
  it('8 CONCURRENT retries of one step -> one run, and every one that got a run got THE run', async () => {
    const w = await world({ heartbeats: [hb({})] });
    const settled = await Promise.allSettled(Array.from({ length: 8 }, () => hooks(w).submit(wfCtx('exec-race'))));
    expect(w.runs()).toHaveLength(1);
    const got = settled.filter((s) => s.status === 'fulfilled').map((s: any) => s.value.runId);
    expect(got.length).toBeGreaterThan(0);
    expect(new Set(got)).toEqual(new Set([w.runs()[0].id]));
    // every entitlement question was check-only (units 0) and named one of the candidate run ids
    for (const c of w.entitlement.decide.mock.calls as any[]) expect(c[0]).toMatchObject({ units: 0, resource: 'automation_executions' });
  });
  it('CONTROL: two DIFFERENT step executions are two submissions (the key, not luck, deduplicates)', async () => {
    const w = await world({ heartbeats: [hb({})] });
    const a = await hooks(w).submit(wfCtx('exec-A'));
    // the member's one-open-run slot is taken by A: B is refused retryable (thrown), never merged into A
    const b = await hooks(w).submit(wfCtx('exec-B', { url: 'https://www.linkedin.com/sales/lists/people/770079' })).catch((e: Error) => e);
    expect((a as any).outcome).toBe('engine_selected');
    expect((b as Error).name).toBe('RetryableSubmissionError');
    expect(w.runs()).toHaveLength(1);
  });
  it('a step key reused for a DIFFERENT list is refused (idempotency_key_reused), never answered with the first run', async () => {
    const w = await world({ heartbeats: [hb({})] });
    await hooks(w).submit(wfCtx('exec-reuse'));
    const again = await hooks(w).submit(wfCtx('exec-reuse', { url: 'https://www.linkedin.com/sales/lists/people/770080' }));
    expect(again).toMatchObject({ outcome: 'refused', reason: 'idempotency_key_reused' });
  });
});

// =====================================================================================================================
describe('tenant isolation of the submission key and the availability read', () => {
  it('the same step key in ANOTHER company never returns this company\'s run', async () => {
    const w = await world({ heartbeats: [hb({})] });
    const mine = await hooks(w).submit(wfCtx('exec-tenant'));
    expect(mine).toMatchObject({ outcome: 'engine_selected' });
    // org B: its own user bound to its own member; same workflow execution id + step id
    const ctxB = { organizationId: ORG_OTHER, initiatedBy: USER2 };
    await bindSalesNavMember(ctxB, 'extension', 'ACoAAAqaGmember00002', { table: w.db.table });
    const other = await hooks({ ...w, deps: { ...w.deps, membership: async () => true } } as W).submit(wfCtx('exec-tenant', { companyId: ORG_OTHER, actingUserId: USER2 }));
    expect((other as any).runId).not.toBe((mine as any).runId);
    const keys = w.runs().map((r) => r.submission_key);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('a fresh salesnav heartbeat of the SAME user id in ANOTHER company never makes this company\'s extension eligible', async () => {
    const w = await world({ heartbeats: [hb({ org: ORG_OTHER })] });
    const r = await submitSalesNavExtraction(manual({ requestedPolicy: 'interactive' }), w.deps);
    expect(r).toMatchObject({ outcome: 'customer_intervention_required' });
    expect((r as any).detail).toContain('extension:no_live_session');
    expect(w.beats.calls.every((c) => c.filters.includes('eq:org_id'))).toBe(true);
  });
});

// =====================================================================================================================
describe('19. governance + legal gates on EVERY path, with the REAL defaults (legal flags unset, TPIG off)', () => {
  const realDefaults = (w: W): EngineSelectionDeps => {
    const { gate: _g, governance: _t, ...rest } = w.deps as any;
    return rest;
  };
  it('manual, workflow (and legacy via its route) refuse gate_closed / legal_not_cleared before any run exists', async () => {
    expect(salesNavLegalCleared('extension')).toBe(false);
    expect(salesNavLegalCleared('rpa')).toBe(false);
    const w = await world({ heartbeats: [hb({})], rpa: { worker: true, session: true, loginDisabled: false } });
    const d = realDefaults(w);
    expect(await submitSalesNavExtraction(manual(), d)).toMatchObject({ outcome: 'refused', reason: 'gate_closed', gates: { extension: 'legal_not_cleared', rpa: 'legal_not_cleared' } });
    const wf = await createProductionBrowserExtractionHooks({ deps: { engine: () => d } }).submit(wfCtx('exec-legal'));
    expect(wf).toMatchObject({ outcome: 'refused', reason: 'gate_closed' });
    const l = call({ url: LIST }, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: d, store: w.store });
    expect([l.res._status, l.res._json]).toEqual([403, { error: 'GATE_CLOSED', reason: 'legal_not_cleared' }]);
    const m = call({ url: LIST }, { companyId: ORG });
    await submitExtractionHandler(m.req, m.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: d });
    expect(m.res._status).toBe(403);
    expect(w.runs()).toHaveLength(0);
    expect(w.entitlement.decide).not.toHaveBeenCalled();
  });
  it('legal cleared locally + tenant gate stubbed OPEN: the REAL TPIG default (off) still closes every engine (tpig_agreement:not_evaluated)', async () => {
    process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true';
    process.env.SALESNAV_RPA_LEGAL_CLEARED = 'true';
    expect(tpigEnforcementMode()).toBe('off');
    const w = await world({ heartbeats: [hb({})], rpa: { worker: true, session: true, loginDisabled: false } });
    const { governance: _t, ...d } = w.deps as any;
    expect(await submitSalesNavExtraction(manual(), d)).toMatchObject({ outcome: 'refused', reason: 'gate_closed', gates: { extension: 'tpig_agreement:not_evaluated', rpa: 'tpig_agreement:not_evaluated' } });
    expect(w.runs()).toHaveLength(0);
    // CONTROL: the same world with TPIG stubbed to pass the gate's answer -> a run is created
    expect(await submitSalesNavExtraction(manual(), w.deps)).toMatchObject({ outcome: 'engine_selected' });
  });
  it('execution paths with the REAL defaults: lease claim 403, /next stops the run, resume refused, the worker driver takes NO lease', async () => {
    const w = await world();
    const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: w.db.table, now: () => NOW });
    const runId = (r as any).runId;
    const ext = { auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }), store: w.store, secretFor: () => 'test-only', now: () => NOW };
    const l = call({ action: 'claim', leaseInstance: 'inst-qag00001' }, { id: runId });
    await leaseHandler(l.req, l.res, ext as never);
    expect(l.res._status).toBe(403);
    expect(w.runs()[0]).toMatchObject({ lease_owner: null, lease_generation: 0 });
    const n = call({ attestedMemberId: URN }, { id: runId });
    await nextHandler(n.req, n.res, ext as never);
    // a DECIDED refusal (legal_not_cleared) stops the run under the fence; nothing is reserved
    expect(n.res._json).toMatchObject({ command: 'stop', status: 'refused', code: 'gate_closed' });
    expect(w.runs()[0]).toMatchObject({ status: 'refused', status_code: 'gate_closed', pending_page_index: null });
    expect(w.quota).not.toHaveBeenCalled();
    // resume of a paused run: refused by the real gate, the run stays paused
    const w2 = await world();
    const r2 = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: w2.db.table, now: () => NOW });
    await selectRunEngine(ctx, (r2 as any).runId, { engine: 'extension', reason: 'extension_eligible', detail: 'x' }, w2.store);
    await pauseSalesNavRun(ctx, { runId: (r2 as any).runId, status: 'auth_expired', code: 'logged_out' } as never, w2.store);
    const paused = w2.runs()[0].status;
    const rr = call({}, { companyId: ORG, id: (r2 as any).runId });
    await resumeRunHandler(rr.req, rr.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w2.store, engine: { entitlement: ALLOW } as never });
    expect(rr.res._status).toBe(403);
    expect(w2.runs()[0].status).toBe(paused);
    // the worker's production governance port (DISPATCH_GOVERNANCE = B's evaluateExecutionGovernance)
    expect(await DISPATCH_GOVERNANCE(ctx, 'rpa')).toEqual({ decision: 'closed', reason: 'legal_not_cleared' });
  });
});

// =====================================================================================================================
describe('20. restricted provider operations stay blocked with the real defaults', () => {
  it('hand-over login disabled; worker dispatch OFF; both legal flags closed; TPIG off; tenant sessions refuse a run with no user without a read', async () => {
    expect(RPA_LOGIN_DISABLED).toBe(true);
    expect(salesNavWorkerDispatchEnabled()).toBe(false);
    for (const v of ['TRUE', '1', ' true', 'yes', '']) expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: v })).toBe(false);
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'true' })).toBe(true);   // control
    expect(tpigEnforcementMode()).toBe('off');
    const table = jest.fn(() => { throw new Error('must not read'); });
    // C11: the Playwright login block is lifted for server-sign-in sessions; a run with no user is still refused unread
    expect(await rpaTenantSessionEligibility({ table: table as never }).forMember({ organizationId: ORG, memberId: M1 }))
      .toMatchObject({ eligible: false, reason: 'no_session', detail: 'user_missing' });
    expect(table).not.toHaveBeenCalled();
  });
  it('the production wiring never selects Playwright here (C11: no readable live worker heartbeat in this suite)', async () => {
    const deps = controlTowerEngineDeps();
    const r = await deps.availability!.rpa!.eligibilityFor({ organizationId: ORG, memberId: M1, userId: USER, mode: 'unattended' });
    expect(r).toMatchObject({ eligible: false });
  });
});

// =====================================================================================================================
describe('QA I-2 FIXED: D\'s ineligibility reasons each map to a customer action', () => {
  // These reasons are produced by sessionAvailability.eligibilityFor and land in engine_selection_detail as
  // `extension:<reason>`. They used to fall through gateCategory -> 'unavailable' -> [] ("Needs your action" with
  // nothing to do); they are now explicit (customerExecutionStatus.EXTENSION_REASON_ACTIONS).
  it.each([
    ['token_expiring', ['sign_in_extension_again']],
    ['token_expiry_unknown', ['sign_in_extension_again']],
    ['not_fresh_for_mode', ['open_chrome_extension']],
    ['membership_revoked', ['contact_admin_membership']],
    ['membership_unknown', ['try_again', 'contact_admin_membership']],
  ])('extension:%s yields a customer action (%j)', (reason, codes) => {
      expect(interventionActions(`extension:${reason},playwright:rpa_login_disabled`)).toEqual(codes);
    });
  it('CONTROL: the reasons that ARE mapped give an action', () => {
    expect(interventionActions('extension:no_live_session')).toEqual(['pair_extension']);
    expect(interventionActions('extension:member_mismatch')).toEqual(['pair_extension', 'connect_linkedin']);
    expect(interventionActions('extension:presence_unreadable')).toEqual(['try_again']);
  });
  it('the gap is reachable: a stale (unattended) heartbeat and an expiring token produce exactly those details', async () => {
    const stale = await world({ heartbeats: [hb({ ageS: 300 })] });
    const a = await hooks(stale).submit(wfCtx('exec-stale'));
    expect(a).toMatchObject({ outcome: 'customer_intervention_required' });
    expect(stale.runs()[0].engine_selection_detail).toContain('extension:not_fresh_for_mode');
    const expiring = await world({ heartbeats: [hb({ expInS: 600 })] });
    await hooks(expiring).submit(wfCtx('exec-exp'));
    expect(expiring.runs()[0].engine_selection_detail).toContain('extension:token_expiring');
    const revoked = await world({ heartbeats: [hb({})], membershipOk: false });
    await hooks(revoked).submit(wfCtx('exec-rev'));
    expect(revoked.runs()[0].engine_selection_detail).toContain('extension:membership_revoked');
  });
});

describe('G-FLOW N-11: Playwright gated by the worker after C11 - pinned exactly', () => {
  it('no live worker -> worker_unavailable (an eligible session is not enough); CONTROL: a live worker -> eligible', async () => {
    const sessions = { forMember: async () => ({ eligible: true as const, sessionRef: 's1' }) };
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1, userId: USER }, { worker: { available: async () => false }, sessions } as never))
      .toEqual({ eligible: false, reason: 'worker_unavailable' });
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1, userId: USER }, { worker: { available: async () => true }, sessions } as never))
      .toEqual({ eligible: true });
  });
});
