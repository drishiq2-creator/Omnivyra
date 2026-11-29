/**
 * Runtime Control Tower phase 3 (Agent B, 2026-11-29): contracts/WORKFLOW-SUBMISSION.md + EXECUTION-LIFECYCLE.md.
 * Synthetic only (the shared fake 073 store + the 20270315000020 lease double). Every refusal is paired with a
 * failing control: the same scenario with the one guarded condition flipped succeeds - so each assertion fails if
 * the guard is removed, and each refusal scenario is shown to EXIST before its refusal is asserted.
 *
 *  1. the manual route, the legacy POST /runs and the workflow step enter through the SAME function;
 *  2. a retried workflow step returns the SAME run (open, and after it ended), never a second one;
 *  3. the legacy route can no longer choose an engine, and is TPIG-gated;
 *  4. TPIG is evaluated on every execution path (lease claim/renew, /next, /pages, resume, the in-process driver);
 *     unreadable governance refuses WITHOUT writing;
 *  5. the legal stop still refuses before any run exists (manual, legacy, workflow);
 *  6. the lifecycle mapping is total over the contract, and the source pins hold.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as selection from '../../services/automationControlPlane/salesNavEngineSelection';
import {
  resumeExtraction, submissionKeyFor, submitSalesNavExtraction, type EngineSelectionDeps, type ExtractionSubmission,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import { evaluateExecutionGovernance } from '../../services/automationControlPlane/executionGovernance';
import {
  contractStatusPairs, EXECUTION_LIFECYCLE_STATES, lifecycleOf, readExtractionExecution, toExecutionView,
} from '../../services/automationControlPlane/executionLifecycle';
import { submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { resumeRunHandler, startRunHandler } from '../../apiHandlers/salesNav/uiRoutes';
import { leaseHandler, nextHandler, pagesHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { decideNextPage, driveRunUnderLease, submitPage } from '../../services/salesNav/loop';
import { bindSalesNavMember, closeSalesNavRun, pauseSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { createBrowserExtractionWorkflowStepBuilder } from '../../services/orchestration/distributed/domain/browserExtractionWorkflowStepBuilder';
import { createProductionBrowserExtractionHooks, workflowSubmission } from '../../services/orchestration/distributed/domain/production/productionBrowserExtractionHooks';
import { validateQueuePayloadShape } from '../../services/orchestration/distributed/queuePayloadHydrator';
import { createWorkflowStepRegistry } from '../../services/orchestration/distributed/workflowStepRegistry';
import type { BrowserExtractionContext } from '../../services/orchestration/distributed/domain/domainWorkflowTypes';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-wf';
const USER = 'user-wf';
const M1 = 'ACoAAAwfSubmit000001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/80080';
const LIST2 = 'https://www.linkedin.com/sales/lists/people/80081';
const NOW = new Date('2026-11-29T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-wf000001';
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
/** TPIG stubbed to pass the gate's answer through (unit tests only); the production default is CLOSED while TPIG is off. */
const TPIG_PASS = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => (g.allowed ? { allowed: true, reason: g.reason } : g);
const TPIG_CLOSED = async () => ({ allowed: false, reason: 'tpig_agreement:not_accepted' });
const TPIG_UNREADABLE = async () => ({ allowed: false, reason: 'tpig_agreement:unreadable' });
const ALLOW = { decide: async () => ({ decision: 'allowed' as const }) };
const lead = (k: string) => ({ lead_key: k, full_name: `Lead ${k}`, title: 'Head of Data', company_name: 'Synthetic Co' });

function call(body: unknown, query: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method: 'POST', query, body, headers } as any, res };
}

async function world(over: Partial<EngineSelectionDeps> = {}) {
  const db = fakeDb();
  let seq = 0;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count ?? 25, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const presence = { liveSessions: jest.fn(async () => [{ userId: USER, product: 'salesnav' as string | null, lastSeenAt: NOW.toISOString() }]) };
  const emit = jest.fn(async () => undefined);
  const deps: EngineSelectionDeps = {
    gate: OPEN_GATE, governance: TPIG_PASS as never, presence, store, entitlement: ALLOW, membership: async () => true,
    newRunId: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, emit, ...over,
  };
  return { db, rpc, quota, store, presence, deps, emit, runs: () => db.t.salesnav_extraction_runs };
}
type World = Awaited<ReturnType<typeof world>>;

const wfCtx = (executionId = 'exec-1', url = LIST): BrowserExtractionContext => ({
  executionId, companyId: ORG, workflowId: 'campaign-7', provider: 'linkedin_sales_navigator', url, actingUserId: USER,
  expectedProviderAccountId: null, stepId: 'bx_submit', result: null,
  completion: 'submit_only', awaitTimeoutSeconds: 86_400, onTimeout: 'fail', suspendedSince: null, awaited: null,
});
const hooksFor = (w: World) => createProductionBrowserExtractionHooks({ deps: { engine: () => w.deps } });
const manual = (url = LIST, key: string | null = null): ExtractionSubmission => ({
  v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, provider: 'linkedin_sales_navigator', url, workflow: null,
  idempotencyKey: key, requestedPolicy: 'interactive',
});

// ---------------------------------------------------------------------------------------------------------------------
describe('1. ONE entry: the manual route, the legacy POST /runs and the workflow step call the SAME function', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED']) { saved[k] = process.env[k]; }
    process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('each surface reaches submitSalesNavExtraction with the canonical request (source + policy set by the caller, never the body)', async () => {
    const spy = jest.spyOn(selection, 'submitSalesNavExtraction');
    const w = await world();
    // manual route
    const m = call({ url: LIST, transport: 'rpa', requestedPolicy: 'unattended', source: 'workflow' }, { companyId: ORG });
    await submitExtractionHandler(m.req, m.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps });
    // legacy route
    const l = call({ url: LIST, transport: 'rpa' }, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps, store: w.store });
    // workflow step (hooks created AFTER the spy: they bind the entry at creation)
    // (the member already has an open run for LIST: this keyed submission is refused run_already_open - retryable,
    // so the hook throws; the point here is only WHICH function it entered)
    await hooksFor(w).submit(wfCtx('exec-1', LIST2)).catch(() => undefined);
    expect(spy).toHaveBeenCalledTimes(3);
    const reqs = spy.mock.calls.map((c) => c[0]);
    expect(reqs.map((r) => [r.source, r.requestedPolicy])).toEqual([['manual', 'interactive'], ['manual', 'interactive'], ['workflow', 'unattended']]);
    for (const r of reqs) expect(Object.keys(r).sort()).not.toContain('transport');
    // the ONE event per submission is written by the entry itself
    expect(w.emit).toHaveBeenCalledTimes(3);
  });

  it('source pin: store.startSalesNavRun has exactly ONE production caller - the Control Tower entry', () => {
    const root = path.resolve(__dirname, '../../..');
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (!['node_modules', 'tests', '__tests__', '.next', '.git'].includes(e.name)) walk(p); continue; }
        if (!/\.(ts|tsx)$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) continue;
        const src = fs.readFileSync(p, 'utf8');
        // a CALL, not a declaration / type / comment mention
        for (const line of src.split('\n')) {
          if (/^\s*(\/\/|\*)/.test(line)) continue;
          if (/(?<![A-Za-z0-9_])startSalesNavRun\s*\(/.test(line) && !/function\s+startSalesNavRun/.test(line) && !/startSalesNavRun\(ctx: SalesNavCallerContext, input/.test(line)) {
            hits.push(path.relative(root, p).replace(/\\/g, '/'));
          }
        }
      }
    };
    walk(path.join(root, 'backend'));
    walk(path.join(root, 'pages'));
    expect(hits).toEqual(['backend/services/automationControlPlane/salesNavEngineSelection.ts']);
    // failing control: the pin's scanner DOES see a call written the way the old legacy route wrote it
    const legacyLine = "  const started = await startSalesNavRun(ctx, { transport: b.transport, url: b.url }, routedStore(deps));";
    expect(/(?<![A-Za-z0-9_])startSalesNavRun\s*\(/.test(legacyLine)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('2. a retried workflow step returns the SAME run', () => {
  it('retry while open -> the same run; after it ENDED -> still the same run (existing_run); never a second run', async () => {
    const w = await world();
    const h = hooksFor(w);
    const first = await h.submit(wfCtx('exec-1'));
    expect(first).toMatchObject({ outcome: 'engine_selected', runId: expect.any(String) });
    const again = await h.submit(wfCtx('exec-1'));
    expect(again).toMatchObject({ outcome: 'existing_run', runId: first.runId });
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0]).toMatchObject({
      submission_key: submissionKeyFor(ORG, 'workflow', 'exec-1:bx_submit'), submission_source: 'workflow',
      execution_mode: 'unattended', workflow_execution_id: 'exec-1', workflow_step_id: 'bx_submit',
    });
    // the run ends; the step is retried (a lost ack): the SAME (terminal) run, no second extraction
    expect(await closeSalesNavRun(ctx, { runId: first.runId!, status: 'completed', code: 'no_next_page' }, w.store)).toBe('ok');
    const late = await h.submit(wfCtx('exec-1'));
    expect(late).toMatchObject({ outcome: 'existing_run', runId: first.runId });
    expect(w.runs()).toHaveLength(1);
    // failing control: a DIFFERENT workflow execution is a different submission -> a new run is created
    const other = await h.submit(wfCtx('exec-2'));
    expect(other).toMatchObject({ outcome: 'engine_selected' });
    expect(other.runId).not.toBe(first.runId);
    expect(w.runs()).toHaveLength(2);
  });

  it('through the EXISTING step registry: the registered builder builds one stable step; re-running it is the same run', async () => {
    const w = await world();
    const registry = createWorkflowStepRegistry({ telemetry: { emit: () => undefined } });
    registry.register(createBrowserExtractionWorkflowStepBuilder({ serviceHooks: hooksFor(w) }) as never);
    const hydrated: any = {
      payload: { schemaVersion: 1, workflowType: 'browser_extraction', executionId: 'exec-9', companyId: ORG,
        // round 4: 'await_result' is the default; this test is about the submit step, so it asks for submit_only
        workflowParams: { subType: 'browser_extraction', provider: 'linkedin_sales_navigator', url: LIST, actingUserId: USER, completion: 'submit_only' } },
      queueEntry: { queueEntryId: 'q-1' }, execution: { executionId: 'exec-9' }, restored: null,
    };
    const a = await registry.build<BrowserExtractionContext>(hydrated);
    expect(a.steps.map((s) => s.id)).toEqual(['bx_submit']);
    // round 4: NO idempotency fingerprint - the governor records it BEFORE the step runs, so a retry-safe throw was
    // "suppressed" on the queue retry (the step completed without a run). The 080 submission key (asserted below:
    // same step -> same run) and the checkpoint are its idempotency. Failing control: workflowAwaitBrowserExtraction J.
    expect(a.steps[0].idempotency).toBeUndefined();
    await a.steps[0].run(a.context);
    const b = await registry.build<BrowserExtractionContext>(hydrated);
    await b.steps[0].run(b.context);
    expect(a.context.result?.runId).toBeTruthy();
    expect(b.context.result).toMatchObject({ outcome: 'existing_run', runId: a.context.result?.runId });
    expect(w.runs()).toHaveLength(1);
    // downstream reads the run back by its submission (steps return nothing)
    const view = await readExtractionExecution(ctx, { submission: { source: 'workflow', idempotencyKey: 'exec-9:bx_submit' } }, { store: w.store, now: () => NOW });
    expect(view).toMatchObject({ runId: a.context.result?.runId, lifecycle: 'running', submission: { source: 'workflow', workflowExecutionId: 'exec-9', stepId: 'bx_submit' } });
  });

  it('a concurrent duplicate of the same step (the key index wins) -> one run, both answers name it', async () => {
    const w = await world();
    const [a, b] = await Promise.all([hooksFor(w).submit(wfCtx('exec-c')), hooksFor(w).submit(wfCtx('exec-c'))]);
    expect(w.runs()).toHaveLength(1);
    expect(a.runId).toBe(w.runs()[0].id);
    expect(b.runId).toBe(w.runs()[0].id);
  });

  it('the same key with a DIFFERENT list is refused idempotency_key_reused (final: the step completes, nothing created)', async () => {
    const w = await world();
    await hooksFor(w).submit(wfCtx('exec-k', LIST));
    await closeSalesNavRun(ctx, { runId: w.runs()[0].id, status: 'completed', code: 'no_next_page' }, w.store);
    expect(await hooksFor(w).submit(wfCtx('exec-k', LIST2))).toEqual({ outcome: 'refused', runId: null, reason: 'idempotency_key_reused' });
    expect(w.runs()).toHaveLength(1);
  });

  it('FINAL refusals complete the step (no throw); only retry-safe ones throw', async () => {
    const wFinal = await world({ entitlement: { decide: async () => ({ decision: 'quota_exceeded' as const }) } });
    await expect(hooksFor(wFinal).submit(wfCtx())).resolves.toEqual({ outcome: 'refused', runId: null, reason: 'entitlement_quota_exceeded' });
    const wRetry = await world({ entitlement: { decide: async () => ({ decision: 'unavailable' as const }) } });
    await expect(hooksFor(wRetry).submit(wfCtx())).rejects.toMatchObject({ name: 'RetryableSubmissionError', reason: 'entitlement_unavailable' });
    expect(wFinal.runs()).toHaveLength(0);
    expect(wRetry.runs()).toHaveLength(0);
    // control: entitlement allowed -> a run
    const wOk = await world();
    await expect(hooksFor(wOk).submit(wfCtx())).resolves.toMatchObject({ outcome: 'engine_selected' });
  });

  it('a workflow can never ask for the interactive policy; an engine field in the params is refused at build time', async () => {
    const w = await world();
    const req = { ...workflowSubmission(wfCtx()), requestedPolicy: 'interactive' as const };
    expect(await submitSalesNavExtraction(req, w.deps)).toMatchObject({ outcome: 'refused', reason: 'execution_policy_not_permitted' });
    expect(w.runs()).toHaveLength(0);
    const b = createBrowserExtractionWorkflowStepBuilder({ serviceHooks: hooksFor(w) });
    const hydrated = (params: Record<string, unknown>): any => ({
      payload: { schemaVersion: 1, workflowType: 'browser_extraction', executionId: 'e', companyId: ORG, workflowParams: params },
      queueEntry: { queueEntryId: 'q' }, execution: { executionId: 'e' }, restored: null,
    });
    const good = { subType: 'browser_extraction', provider: 'linkedin_sales_navigator', url: LIST, actingUserId: USER, completion: 'submit_only' };
    await expect(b.build({ hydrated: hydrated({ ...good, transport: 'rpa' }) })).rejects.toThrow(/ENGINE_FIELD_FORBIDDEN/);
    await expect(b.build({ hydrated: hydrated({ ...good, engine: 'rpa' }) })).rejects.toThrow(/ENGINE_FIELD_FORBIDDEN/);
    await expect(b.build({ hydrated: hydrated(good) })).resolves.toMatchObject({ steps: [{ id: 'bx_submit' }] });
  });

  it('a workflow acting user who is no longer a member is refused before any read of the binding', async () => {
    const w = await world({ membership: async () => false });
    expect(await hooksFor(w).submit(wfCtx())).toEqual({ outcome: 'refused', runId: null, reason: 'member_unresolved' });
    const wDown = await world({ membership: async () => 'unreadable' });
    await expect(hooksFor(wDown).submit(wfCtx())).rejects.toMatchObject({ reason: 'store_unreadable' });
    expect(w.runs()).toHaveLength(0);
  });

  it('the hydrator accepts browser_extraction (it refused it before this change)', () => {
    const p = { schemaVersion: 1, workflowType: 'browser_extraction', executionId: 'e', companyId: ORG };
    expect(validateQueuePayloadShape(p)).toMatchObject({ ok: true });
    expect(validateQueuePayloadShape({ ...p, workflowType: 'browser_extractionX' })).toMatchObject({ ok: false, code: 'unknown_workflow_type' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('3. the legacy POST /runs can no longer choose an engine, and is TPIG-gated', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { saved.e = process.env.SALESNAV_EXTENSION_LEGAL_CLEARED; process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true'; });
  afterEach(() => { if (saved.e === undefined) delete process.env.SALESNAV_EXTENSION_LEGAL_CLEARED; else process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = saved.e; });
  const legacy = async (w: World, body: Record<string, unknown>, engine: Partial<EngineSelectionDeps> = {}) => {
    const l = call(body, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: { ...w.deps, ...engine }, store: w.store });
    return l.res;
  };

  it("transport 'rpa' / 'unipile' in the body is ignored: the Control Tower selects (here the extension); legacy 201 shape kept", async () => {
    for (const transport of ['rpa', 'unipile', 'vayne', undefined]) {
      const w = await world();
      const res = await legacy(w, { url: LIST, transport });
      expect(res._status).toBe(201);
      expect(res._json).toMatchObject({ runId: expect.any(String), kind: 'lead_list', canonicalUrl: LIST });
      expect(res._headers.Deprecation).toBe('true');
      expect(w.runs()).toHaveLength(1);
      expect(w.runs()[0]).toMatchObject({ transport: 'extension', active_route: 'extension', engine_selection_reason: 'extension_eligible', submission_source: 'manual' });
    }
  });

  it("the body cannot force Playwright: with the extension unavailable the run waits for the customer - it is NOT routed to 'rpa'", async () => {
    const w = await world({ presence: { liveSessions: async () => [] } });
    const res = await legacy(w, { url: LIST, transport: 'rpa' });
    expect(res._status).toBe(201);
    expect(w.runs()[0]).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required' });
    expect(w.runs()[0].active_route).toBe('extension');
  });

  it('TPIG closed -> 403 GATE_CLOSED and NO run; control: TPIG passing -> 201', async () => {
    const w = await world();
    const res = await legacy(w, { url: LIST, transport: 'extension' }, { governance: TPIG_CLOSED as never });
    expect(res._status).toBe(403);
    expect(res._json.error).toBe('GATE_CLOSED');
    expect(w.runs()).toHaveLength(0);
    // the production default governance (TPIG off -> not evaluated) is closed too
    const wd = await world();
    const def = await legacy(wd, { url: LIST }, { governance: undefined });
    expect(def._status).toBe(403);
    expect(wd.runs()).toHaveLength(0);
    // control
    const ok = await legacy(await world(), { url: LIST, transport: 'extension' });
    expect(ok._status).toBe(201);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('4. TPIG on EVERY execution path (closed closes or refuses; unreadable refuses and writes nothing)', () => {
  async function running(govern: unknown = TPIG_PASS) {
    const w = await world();
    const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: w.db.table, now: () => NOW });
    if (!('runId' in r)) throw new Error('no run');
    const ingest = jest.fn(async ({ records }: any) => ({ organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
      outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })) }));
    const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
    const ext = (g: unknown): SalesNavExtensionDeps => ({
      auth: async () => ({ session: SESSION }), gate: OPEN_GATE, governance: g as never, legalCleared: () => true, store: w.store,
      screen: screen as never, ingest: ingest as never, secretFor: () => 'test-only-secret', now: () => NOW,
    });
    const loop = (g: unknown) => ({ store: w.store, gate: OPEN_GATE, governance: g as never, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: () => NOW });
    return { ...w, runId: r.runId, ext, loop, ingest, screen, govern, run: () => w.runs()[0] };
  }
  const lease = async (e: Awaited<ReturnType<typeof running>>, action: string, g: unknown, extra: Record<string, unknown> = {}) => {
    const l = call({ action, leaseInstance: INSTANCE, ...extra }, { id: e.runId });
    await leaseHandler(l.req, l.res, e.ext(g));
    return l.res;
  };

  it('lease CLAIM: TPIG closed -> 403, no lease written; unreadable -> 503, nothing written; control: claimed', async () => {
    const e = await running();
    const closed = await lease(e, 'claim', TPIG_CLOSED);
    expect([closed._status, closed._json.error]).toEqual([403, 'GATE_CLOSED']);
    expect(e.run()).toMatchObject({ lease_owner: null, lease_generation: 0, status: 'running' });
    const unread = await lease(e, 'claim', TPIG_UNREADABLE);
    expect([unread._status, unread._json.error]).toEqual([503, 'GOVERNANCE_UNREADABLE']);
    expect(e.run()).toMatchObject({ lease_owner: null, lease_generation: 0, status: 'running' });
    const ok = await lease(e, 'claim', TPIG_PASS);
    expect(ok._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
  });

  it('lease RENEW: TPIG closed -> 403 (the lease is not extended); RELEASE is never governed', async () => {
    const e = await running();
    await lease(e, 'claim', TPIG_PASS);
    const before = e.run().lease_expires_at;
    const closed = await lease(e, 'renew', TPIG_CLOSED, { leaseGeneration: 1 });
    expect(closed._status).toBe(403);
    expect(e.run().lease_expires_at).toBe(before);
    const ok = await lease(e, 'renew', TPIG_PASS, { leaseGeneration: 1 });
    expect(ok._json).toMatchObject({ outcome: 'renewed' });
    const rel = await lease(e, 'release', TPIG_CLOSED, { leaseGeneration: 1 });
    expect(rel._json).toMatchObject({ outcome: 'released' });
  });

  it('/next: TPIG closed -> the run is closed refused/gate_closed, nothing reserved; control: a read command', async () => {
    const e = await running();
    const n = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(n.req, n.res, e.ext(TPIG_CLOSED));
    expect(n.res._json).toMatchObject({ command: 'stop', status: 'refused', code: 'gate_closed' });
    expect(e.run()).toMatchObject({ status: 'refused', status_code: 'gate_closed', pending_page_index: null });
    expect(e.quota).not.toHaveBeenCalled();
    const c = await running();
    const ok = call({ attestedMemberId: URN }, { id: c.runId });
    await nextHandler(ok.req, ok.res, c.ext(TPIG_PASS));
    expect(ok.res._json).toMatchObject({ command: 'read', pageIndex: 0 });
  });

  it('/next: TPIG UNREADABLE -> 503 GOVERNANCE_UNREADABLE and the run is NOT closed (B-Q6)', async () => {
    const e = await running();
    const n = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(n.req, n.res, e.ext(TPIG_UNREADABLE));
    expect([n.res._status, n.res._json.error]).toEqual([503, 'GOVERNANCE_UNREADABLE']);
    expect(e.run()).toMatchObject({ status: 'running', status_code: null });
    expect(e.run().pending_page_index ?? null).toBeNull();
    expect(e.quota).not.toHaveBeenCalled();
    // a flag that cannot be read is the same: no close (it used to close the run refused)
    const f = await running();
    const d = await decideNextPage(ctx, f.runId, { route: 'extension', attestedMemberId: URN },
      { ...f.loop(TPIG_PASS), gate: async () => ({ allowed: false, reason: 'flag_unreadable:salesnav_extraction' }) });
    expect(d).toMatchObject({ kind: 'refusal', http: 503, error: 'GOVERNANCE_UNREADABLE' });
    expect(f.run().status).toBe('running');
  });

  it('/pages: TPIG closed between /next and /pages -> nothing ingested, run closed refused/gate_closed; unreadable -> 503, nothing written', async () => {
    const e = await running();
    const d = await decideNextPage(ctx, e.runId, { route: 'extension', attestedMemberId: URN }, e.loop(TPIG_PASS));
    expect(d).toMatchObject({ kind: 'read', pageIndex: 0 });
    const page = { route: 'extension' as const, pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 50,
      leads: [lead('wfKey00001'), lead('wfKey00002')], readerVersion: 'snr-1', attestedMemberId: URN };
    const unread = await submitPage(ctx, e.runId, page, e.loop(TPIG_UNREADABLE));
    expect(unread).toMatchObject({ kind: 'refusal', http: 503, error: 'GOVERNANCE_UNREADABLE' });
    expect(e.run()).toMatchObject({ status: 'running', pending_page_index: 0, pages_read: 0 });
    const closed = await submitPage(ctx, e.runId, page, e.loop(TPIG_CLOSED));
    expect(closed).toMatchObject({ kind: 'refusal', http: 403, error: 'GATE_CLOSED', extra: { closed: true, code: 'gate_closed' } });
    expect(e.ingest).not.toHaveBeenCalled();
    expect(e.screen).not.toHaveBeenCalled();
    expect(e.run()).toMatchObject({ status: 'refused', status_code: 'gate_closed', pages_read: 0 });
    // control: the same page with TPIG passing is ingested
    const c = await running();
    await decideNextPage(ctx, c.runId, { route: 'extension', attestedMemberId: URN }, c.loop(TPIG_PASS));
    const ok = await submitPage(ctx, c.runId, page, c.loop(TPIG_PASS));
    expect(ok).toMatchObject({ kind: 'ok' });
    expect(c.ingest).toHaveBeenCalledTimes(1);
  });

  it('/pages over HTTP: the extension handler passes its governance to the shared loop (closed -> 403, no ingest)', async () => {
    const e = await running();
    await decideNextPage(ctx, e.runId, { route: 'extension', attestedMemberId: URN }, e.loop(TPIG_PASS));
    const p = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 50, reader_version: 'snr-1',
      leads: [lead('wfKey00003')], attestedMemberId: URN }, { id: e.runId });
    await pagesHandler(p.req, p.res, e.ext(TPIG_CLOSED));
    expect(p.res._status).toBe(403);
    expect(e.ingest).not.toHaveBeenCalled();
  });

  it('the in-process driver (Playwright engine path) is governed through the shared loop: TPIG closed -> stopped, no page opened', async () => {
    const e = await running();
    // the run is held by the extension route in this world; select rpa as its route to drive it in-process
    Object.assign(e.run(), { active_route: 'rpa' });
    const readPage = jest.fn(async () => { throw new Error('must not be called'); });
    const r = await driveRunUnderLease(ctx, e.runId, { engine: 'rpa', owner: 'wkr:worker-1.boot-1', attestedMemberId: URN, readPage, readerVersion: 'snr-1' },
      e.loop(TPIG_CLOSED));
    expect(r.stoppedBy).toBe('stop:refused');
    expect(readPage).not.toHaveBeenCalled();
    expect(e.run()).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
  });

  it('resume: TPIG closed -> 403, unreadable -> 503, the run stays paused; control: resumed', async () => {
    const e = await running();
    await pauseSalesNavRun(ctx, { runId: e.runId, status: 'paused_engine_unavailable', code: 'engine_offline' }, e.store);
    const resume = async (g: unknown) => {
      const r = call({}, { companyId: ORG, id: e.runId });
      await resumeRunHandler(r.req, r.res, { requireTenant: (async () => ({ userId: USER })) as never, store: e.store,
        engine: { ...e.deps, governance: g as never }, emit: async () => undefined });
      return r.res;
    };
    expect((await resume(TPIG_CLOSED))._status).toBe(403);
    expect(e.run().status).toBe('paused_engine_unavailable');
    expect((await resume(TPIG_UNREADABLE))._status).toBe(503);
    expect(e.run().status).toBe('paused_engine_unavailable');
    const ok = await resume(TPIG_PASS);
    expect(ok._status).toBe(200);
    expect(e.run().status).toBe('running');
    // entitlement is re-checked on resume (C): unavailable -> refused, nothing written
    await pauseSalesNavRun(ctx, { runId: e.runId, status: 'paused_engine_unavailable', code: 'engine_offline' }, e.store);
    expect(await resumeExtraction(ctx, e.runId, { ...e.deps, entitlement: { decide: async () => ({ decision: 'unavailable' as const }) } }))
      .toEqual({ resumed: false, reason: 'entitlement_unavailable' });
    expect(e.run().status).toBe('paused_engine_unavailable');
  });

  it('evaluateExecutionGovernance: closed vs unreadable are told apart; a throwing port is unreadable; open needs BOTH', async () => {
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: TPIG_PASS as never })).toMatchObject({ decision: 'open' });
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: TPIG_CLOSED as never })).toMatchObject({ decision: 'closed' });
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: TPIG_UNREADABLE as never })).toMatchObject({ decision: 'unreadable' });
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: (async () => { throw new Error('x'); }) as never })).toMatchObject({ decision: 'unreadable' });
    expect(await evaluateExecutionGovernance(ctx, 'rpa', { gate: async () => ({ allowed: false, reason: 'legal_not_cleared' }), governance: TPIG_PASS as never }))
      .toEqual({ decision: 'closed', reason: 'legal_not_cleared' });
    // the default TPIG step (TPIG_ENFORCEMENT_MODE unset = off) is CLOSED even with the gate open
    const savedMode = process.env.TPIG_ENFORCEMENT_MODE; delete process.env.TPIG_ENFORCEMENT_MODE;
    try {
      expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE })).toEqual({ decision: 'closed', reason: 'tpig_agreement:not_evaluated' });
    } finally { if (savedMode !== undefined) process.env.TPIG_ENFORCEMENT_MODE = savedMode; }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('5. legal off still refuses BEFORE any run exists', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED']) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { jest.restoreAllMocks(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('manual route and legacy route: the fixed legal-stop body; the entry is never called; no run', async () => {
    const spy = jest.spyOn(selection, 'submitSalesNavExtraction');
    const w = await world({ gate: undefined });
    const m = call({ url: LIST }, { companyId: ORG });
    await submitExtractionHandler(m.req, m.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps });
    expect([m.res._status, m.res._json]).toEqual([403, { error: 'GATE_CLOSED', reason: 'legal_not_cleared' }]);
    const l = call({ url: LIST, transport: 'rpa' }, { companyId: ORG });
    await startRunHandler(l.req, l.res, { requireTenant: (async () => ({ userId: USER })) as never, engine: w.deps, store: w.store });
    expect([l.res._status, l.res._json]).toEqual([403, { error: 'GATE_CLOSED', reason: 'legal_not_cleared' }]);
    expect(spy).not.toHaveBeenCalled();
    expect(w.runs()).toHaveLength(0);
  });

  it('workflow step with the REAL gate: refused gate_closed (legal_not_cleared, final -> the step completes); no run, no presence read', async () => {
    const w = await world({ gate: undefined });
    const out = await hooksFor(w).submit(wfCtx());
    expect(out).toEqual({ outcome: 'refused', runId: null, reason: 'gate_closed' });
    expect(w.runs()).toHaveLength(0);
    expect(w.presence.liveSessions).not.toHaveBeenCalled();
    // control: the same submission with the gate open creates the run (the refusal above IS the legal gate)
    const r = await submitSalesNavExtraction(workflowSubmission(wfCtx()), { ...w.deps, gate: OPEN_GATE });
    expect(r).toMatchObject({ outcome: 'engine_selected' });
    expect(w.runs()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('6. the shared lifecycle (EXECUTION-LIFECYCLE.md)', () => {
  it('maps EVERY (status, code) the contract allows to exactly one state; unknown is never failed and always final', () => {
    const pairs = contractStatusPairs();
    expect(pairs.length).toBeGreaterThan(20);
    for (const p of pairs) {
      const l = lifecycleOf({ status: p.status, selectionReason: null }).lifecycle;
      expect(EXECUTION_LIFECYCLE_STATES).toContain(l);
      if (p.status === 'unknown') expect(l).toBe('outcome_unknown');
    }
    expect(lifecycleOf({ status: 'queued', selectionReason: 'customer_intervention_required' }).lifecycle).toBe('awaiting_action');
    expect(lifecycleOf({ status: 'queued', selectionReason: null }).lifecycle).toBe('pending');
    expect(lifecycleOf({ status: 'rate_limited', selectionReason: null }).lifecycle).toBe('failed');
    expect(lifecycleOf({ status: 'auth_expired', selectionReason: null })).toEqual({ lifecycle: 'paused', pauseKind: 'needs_reconnect' });
    // a status the map does not know is NEVER success
    expect(lifecycleOf({ status: 'something_new', selectionReason: null }).lifecycle).toBe('outcome_unknown');
  });

  it('a stale running run reads outcome_unknown (final); the view carries no member, lease, URL or user', async () => {
    const w = await world();
    const r = await submitSalesNavExtraction(manual(), w.deps);
    expect(r).toMatchObject({ outcome: 'engine_selected' });
    const row = w.runs()[0];
    const fresh = toExecutionView(row as never, row, NOW);
    expect(fresh).toMatchObject({ lifecycle: 'running', final: false, engine: 'extension', submission: { source: 'manual', executionMode: 'interactive' } });
    const stale = toExecutionView(row as never, row, new Date(NOW.getTime() + 10 * 60_000));
    expect(stale).toMatchObject({ lifecycle: 'outcome_unknown', final: true, code: 'run_stale' });
    const s = JSON.stringify(fresh);
    for (const secret of [M1, LIST, USER, 'lease_owner', 'submission_key']) expect(s).not.toContain(secret);
  });

  it('an unreadable store is unreadable - never "not found" and never a state', async () => {
    const w = await world();
    const broken = { ...w.store, table: fakeDb({ failTable: 'salesnav_extraction_runs' }).table };
    expect(await readExtractionExecution(ctx, { runId: 'x' }, { store: broken })).toBe('unreadable');
    expect(await readExtractionExecution(ctx, { runId: 'nope' }, { store: w.store })).toBeNull();
  });
});
