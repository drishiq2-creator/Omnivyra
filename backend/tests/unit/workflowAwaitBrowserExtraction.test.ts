/**
 * Runtime Control Tower round 4 (Agent B, 2026-11-29) - the browser_extraction workflow SUSPENDS until its extraction
 * reaches a terminal outcome, over the EXISTING engine (thread_runtime execution + checkpoints + queue, the
 * distributed runner, the recovery coordinator, the replay continuation engine, the step registry). Synthetic:
 * in-memory thread_runtime stores, the shared fake 073 store and the 020 lease double. Every assertion is paired with
 * a failing control (the guarded condition flipped) or is shown to fail on the base 69eefa570 (named per test).
 *
 *   A  suspend while the extraction runs (and the base runner never ran a fresh execution at all)
 *   B  a completion event resumes the CORRECT workflow, exactly once
 *   C  duplicate / late callbacks never resume twice
 *   D  dependent steps never run before the await step resumed
 *   E  a worker restart keeps the suspension; the sweep resumes a run whose event was lost
 *   F  failed / refused / cancelled / unknown / blocked extractions are never success
 *   G  cancellation both ways
 *   H  timeout (fail; fail_and_cancel_run)
 *   I  the internal event is a hint: other tenants, manual runs and a forged status resume nothing
 *   J  a retry-safe submit refusal is retried (no longer suppressed by the idempotency fingerprint)
 */
import { claimFromWaiting, readSuspensionMarker } from '../../services/orchestration/recovery/stepSuspension';
import { createInMemoryExecutionStore } from '../../services/threadRuntime/executionStore';
import { createInMemoryExecutionQueue } from '../../services/orchestration/distributed/distributedExecutionQueue';
import { decideAwait } from '../../services/orchestration/distributed/domain/browserExtractionWorkflowStepBuilder';
import { createProductionBrowserExtractionHooks, RetryableSubmissionError } from '../../services/orchestration/distributed/domain/production/productionBrowserExtractionHooks';
import { cancelBrowserExtractionWorkflow, onRunTransition, sweepSuspendedBrowserExtractions } from '../../services/orchestration/distributed/domain/production/browserExtractionResumeService';
import { emitRunTransition, setRunTransitionListener } from '../../services/orchestration/distributed/domain/browserExtractionRunEvents';
import { cancelExtraction } from '../../services/automationControlPlane/executionLifecycle';
import { bindSalesNavMember, closeSalesNavRun, pauseSalesNavRun } from '../../services/salesNav/store';
import { controlTower, ctx, engine, LIST, LIST2, M1, NOW, ORG, ORG_OTHER, quiet, USER, USER2 } from '../helpers/workflowAwaitHarness';

afterEach(() => setRunTransitionListener(null));

// =====================================================================================================================
describe('A. suspend while the extraction runs', () => {
  it('await_result (the default): the run exists and runs; the execution is WAITING with a durable marker; nothing after the await ran', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    const run = e.runOf(id);
    expect(run).toMatchObject({ status: 'running', submission_source: 'workflow', workflow_step_id: 'bx_submit' });
    const exec = await e.status(id);
    expect(exec.executionStatus).toBe('waiting');
    const sus = await readSuspensionMarker(e.store, exec);
    expect(sus).toMatchObject({ marker: { stepId: 'bx_await', ref: { type: 'salesnav_run', runId: run.id }, lastObserved: 'running',
      deadlineAt: new Date(NOW.getTime() + 86_400_000).toISOString() } });
    expect(JSON.stringify(sus)).not.toMatch(/ACoAA|linkedin\.com|user-await/); // ids only - no member, URL or user
    expect(e.consumed).toEqual([]);
    // the queue entry is consumed (no retry scheduled, nothing dead-lettered)
    expect((await e.queue.listByExecution(id)).map((q) => q.status)).toEqual(['completed']);
  });

  it('failing control: submit_only completes once the run is accepted - nothing waits', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ completion: 'submit_only' });
    await e.pump();
    expect(e.runOf(id).status).toBe('running');
    expect((await e.status(id)).executionStatus).toBe('completed');
    expect(await readSuspensionMarker(e.store, await e.status(id))).toBeNull();
  });

  it('the runner runs a FRESH execution at all (on 69eefa570 the claim\'s own lease made it "not stale": no step ran, no run existed)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ completion: 'submit_only' });
    await e.pump();
    expect(e.submits).toEqual([id]);
    expect(ct.runs()).toHaveLength(1);
  });
});

// =====================================================================================================================
describe('B. a completion event resumes the CORRECT workflow exactly once', () => {
  it('run 1 completes -> workflow 1 resumes once with ITS result reference; workflow 2 stays suspended', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const w1 = await e.startWorkflow({}, USER, LIST);
    const w2 = await e.startWorkflow({}, USER2, LIST2);
    await e.pump();
    expect([(await e.status(w1)).executionStatus, (await e.status(w2)).executionStatus]).toEqual(['waiting', 'waiting']);
    e.listen();
    const run1 = e.runOf(w1);
    expect(await closeSalesNavRun(ctx, { runId: run1.id, status: 'completed', code: 'no_next_page' }, ct.store)).toBe('ok');
    expect(await e.delivered()).toEqual(['resume_enqueued']);
    await e.pump();
    expect((await e.status(w1)).executionStatus).toBe('completed');
    expect((await e.status(w2)).executionStatus).toBe('waiting');
    expect(e.consumed).toEqual([{ executionId: w1, ref: { runId: run1.id, lifecycle: 'completed', code: 'no_next_page', counts: expect.any(Object) } }]);
    expect(JSON.stringify(e.consumed)).not.toMatch(/ACoAA|linkedin\.com|full_name|user-await/);
    // the submit step was NOT re-run on resume (checkpoint), and the run was never re-submitted
    expect(e.submits.filter((x) => x === w1)).toHaveLength(1);
    expect(ct.runs()).toHaveLength(2);
  });

  it('failing control: with NO event delivered (no listener) the same completion resumes nothing', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const w1 = await e.startWorkflow();
    await e.pump();
    await closeSalesNavRun(ctx, { runId: e.runOf(w1).id, status: 'completed', code: 'no_next_page' }, ct.store);
    await e.pump();
    expect((await e.status(w1)).executionStatus).toBe('waiting');
    expect(e.consumed).toEqual([]);
  });
});

// =====================================================================================================================
describe('C. duplicate / late callbacks never resume twice', () => {
  it('the event delivered 3x + a sweep -> ONE continuation, ONE resume; a late event after completion does nothing', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    const run = e.runOf(id);
    await closeSalesNavRun(ctx, { runId: run.id, status: 'completed', code: 'no_next_page' }, ct.store);
    e.listen();
    for (let i = 0; i < 3; i += 1) emitRunTransition(ORG, run.id, 'completed', 'no_next_page');
    await e.delivered();
    await sweepSuspendedBrowserExtractions(e.resumeDeps);
    expect((await e.queue.listByExecution(id)).filter((q) => q.kind === 'execution_continuation' && q.status === 'queued')).toHaveLength(1);
    await e.pump();
    expect((await e.status(id)).executionStatus).toBe('completed');
    expect(e.consumed).toHaveLength(1);
    // late: the execution is no longer suspended - the event wakes nothing, nothing is enqueued, nothing runs
    emitRunTransition(ORG, run.id, 'completed', 'no_next_page');
    expect(await e.delivered()).toEqual(['not_suspended']);
    await e.pump();
    expect(e.consumed).toHaveLength(1);
  });

  it('two continuations for the same suspension (dedup bypassed): only the compare-and-set winner resumes', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    const payload = (await e.queue.listByExecution(id))[0].payload;
    await e.queue.enqueue({ executionId: id, companyId: ORG, kind: 'execution_continuation', dedupKey: 'dup-a', payload });
    await e.queue.enqueue({ executionId: id, companyId: ORG, kind: 'execution_continuation', dedupKey: 'dup-b', payload });
    await e.pump();
    expect(e.consumed).toHaveLength(1);
    expect((await e.status(id)).executionStatus).toBe('completed');
  });

  it('the compare-and-set: of 6 concurrent resume/cancel claims on ONE suspension exactly one wins', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    const claims = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => claimFromWaiting(e.store, id, i % 2 ? 'failed' : 'running')));
    expect(claims.filter((c) => c === 'claimed')).toHaveLength(1);
    expect(claims.filter((c) => c === 'not_waiting')).toHaveLength(5);
    // failing control: the scenario exists - a waiting execution IS claimable (once)
    const id2 = await e.startWorkflow({}, USER2, LIST2);
    await e.pump();
    expect(await claimFromWaiting(e.store, id2, 'running')).toBe('claimed');
    expect(await claimFromWaiting(e.store, id2, 'running')).toBe('not_waiting');
  });

  it('failing control: a continuation for a GENUINELY suspended execution does resume (the guard is state, not "ignore repeats")', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    // a wake-up while the run is still running: resumed, re-read, suspended AGAIN (no dependent step ran)
    const payload = (await e.queue.listByExecution(id))[0].payload;
    await e.queue.enqueue({ executionId: id, companyId: ORG, kind: 'execution_continuation', dedupKey: 'early', payload });
    await e.pump();
    expect((await e.status(id)).executionStatus).toBe('waiting');
    expect(e.consumed).toEqual([]);
    e.listen();
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect(await e.delivered()).toEqual(['resume_enqueued']);
    await e.pump();
    expect(e.consumed).toHaveLength(1);
  });
});

// =====================================================================================================================
describe('D. dependent steps never run before the await step resumed', () => {
  it('running -> paused (needs reconnect) -> running: events + sweeps resume nothing; only the completion runs bx_result', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    e.listen();
    const run = e.runOf(id);
    expect(await pauseSalesNavRun(ctx, { runId: run.id, status: 'auth_expired', code: 'logged_out' }, ct.store)).toBe('ok');
    expect(await e.delivered()).toEqual(['kept_suspended:paused']);
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(0);
    await e.pump();
    expect(e.consumed).toEqual([]);
    expect((await e.status(id)).executionStatus).toBe('waiting');
    // resumed by the customer, then completes
    ct.db.t.salesnav_extraction_runs.find((r: any) => r.id === run.id).status = 'running';
    await closeSalesNavRun(ctx, { runId: run.id, status: 'completed', code: 'no_next_page' }, ct.store);
    await e.delivered();
    await e.pump();
    expect(e.consumed.map((c) => c.ref.runId)).toEqual([run.id]);
  });

  it('failing control: a run that is ALREADY completed at the first read runs the dependent step in the same pass', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const prod = createProductionBrowserExtractionHooks({ deps: { engine: () => ct.deps } });
    const e = engine(ct, { clock, submitOverride: async (c) => {
      const r = await prod.submit(c);
      await closeSalesNavRun(ctx, { runId: r.runId!, status: 'completed', code: 'no_next_page' }, ct.store);
      return r;
    } });
    const id = await e.startWorkflow();
    await e.pump();
    expect((await e.status(id)).executionStatus).toBe('completed');
    expect(e.consumed.map((c) => c.executionId)).toEqual([id]);
  });
});

// =====================================================================================================================
describe('E. worker restart keeps the suspension; the sweep resumes a run whose event was lost', () => {
  it('suspend on worker 1; a brand-new engine instance (same durable store + queue) resumes after a LOST event', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const store = createInMemoryExecutionStore(); const queue = createInMemoryExecutionQueue({ telemetry: quiet });
    const before = engine(ct, { clock, store, queue });
    const id = await before.startWorkflow();
    await before.pump();
    expect((await before.status(id)).executionStatus).toBe('waiting');
    // "restart": every in-process component is new; nothing in memory survives except the durable store + queue
    const after = engine(ct, { clock, store, queue });
    // the heartbeat is long stale: the stale reconciler must NOT abandon / reclaim a suspended step
    await new Promise((r) => setTimeout(r, 80));
    expect(await after.reconciler.detect({ limit: 100 })).toEqual([]);
    // the run completes with NO listener anywhere (an SQL-side close / another process): only the sweep can see it
    await closeSalesNavRun(ctx, { runId: after.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect((await sweepSuspendedBrowserExtractions(after.resumeDeps)).woken).toBe(1);
    await after.pump();
    expect((await after.status(id)).executionStatus).toBe('completed');
    expect(after.consumed).toHaveLength(1);
    expect(before.submits.length + after.submits.length).toBe(1);
  });

  it('failing control: the reconciler DOES report a stale waiting execution that is not suspended (on 69eefa570 it reported suspended ones too)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const plain = await e.coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG, workerId: 'w-x' });
    await e.coord.transition({ executionId: plain.executionId, to: 'running' });
    await e.coord.transition({ executionId: plain.executionId, to: 'waiting' });
    const id = await e.startWorkflow();
    await e.pump();
    await new Promise((r) => setTimeout(r, 80));
    const found = (await e.reconciler.detect({ limit: 100 })).map((f) => f.executionId);
    expect(found).toContain(plain.executionId);
    expect(found).not.toContain(id);
    // and before the run is final the sweep wakes nothing
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).outcomes).toEqual({ not_suspended: 1, 'kept_suspended:running': 1 });
  });
});

// =====================================================================================================================
describe('F. a failed / refused / cancelled / unknown / blocked extraction is NEVER success', () => {
  const terminal: Array<[string, string, string]> = [
    ['failed', 'internal_error', 'failed'],
    ['rate_limited', 'site_rate_limit', 'failed'],
    ['refused', 'gate_closed', 'refused'],
    ['cancelled', 'user_cancelled', 'cancelled'],
    ['unknown', 'response_lost', 'outcome_unknown'],
  ];
  it.each(terminal)('run %s/%s -> the execution FAILS terminal (%s); the dependent step never runs', async (status, code, outcome) => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    e.listen();
    expect(await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: status as never, code }, ct.store)).toBe('ok');
    await e.delivered();
    await e.pump();
    const exec = await e.status(id);
    expect(exec.executionStatus).toBe('failed');
    expect(exec.failureReason).toBe(`terminal:bx_await:${outcome}:${code}`);
    expect(e.consumed).toEqual([]);
    expect((await e.queue.listByExecution(id)).every((q) => q.status === 'completed')).toBe(true); // decided: no retry
  });

  it('a final SUBMISSION refusal (no run) fails terminal refused - never awaited, never success', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    ct.deps = { ...ct.deps, entitlement: { decide: async () => ({ decision: 'quota_exceeded' as const }) } } as never;
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    expect(ct.runs()).toHaveLength(0);
    expect((await e.status(id)).executionStatus).toBe('failed');
    expect((await e.status(id)).failureReason).toBe('terminal:bx_await:refused:entitlement_quota_exceeded');
    expect(e.consumed).toEqual([]);
  });

  it('decideAwait is total: only lifecycle "completed" is success; an unmapped final lifecycle is outcome_unknown', () => {
    const o = (lifecycle: string, final: boolean) => ({ runId: 'r', lifecycle, final, code: 'x', startedAt: NOW.toISOString(), counts: {} });
    const at = { nowMs: NOW.getTime(), timeoutSeconds: 3600, suspendedSince: null };
    expect(decideAwait({ ...at, observation: o('completed', true) }).kind).toBe('complete');
    for (const l of ['cancelled', 'refused', 'failed', 'outcome_unknown', 'something_new']) {
      expect(decideAwait({ ...at, observation: o(l, true) })).toMatchObject({ kind: 'terminal' });
    }
    expect(decideAwait({ ...at, observation: o('something_new', true) })).toMatchObject({ outcome: 'outcome_unknown' });
    for (const l of ['pending', 'awaiting_action', 'running', 'paused']) expect(decideAwait({ ...at, observation: o(l, false) }).kind).toBe('suspend');
    expect(decideAwait({ ...at, observation: 'unreadable' }).kind).toBe('suspend');  // a failed read is never a state
    expect(decideAwait({ ...at, observation: null })).toMatchObject({ kind: 'terminal', outcome: 'run_not_found' });
  });
});

// =====================================================================================================================
describe('G. cancellation both ways', () => {
  it('workflow cancel -> the suspended execution fails (workflow_cancelled) AND the run is cancelled through the Control Tower', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    e.listen();
    expect(await cancelBrowserExtractionWorkflow({ organizationId: ORG, executionId: id }, e.resumeDeps)).toEqual({ workflow: 'cancelled', run: 'cancelled' });
    expect(e.runOf(id)).toMatchObject({ status: 'cancelled', status_code: 'user_cancelled' });
    expect(await e.delivered()).toEqual(['not_suspended']); // the run's own cancel event resumes nothing
    await e.pump();
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:cancelled:workflow_cancelled' });
    expect(e.consumed).toEqual([]);
  });

  it('failing control: another company cannot cancel it; without a cancel the run stays running and the workflow waits', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    expect(await cancelBrowserExtractionWorkflow({ organizationId: ORG_OTHER, executionId: id }, e.resumeDeps)).toEqual({ workflow: 'tenant_mismatch', run: 'not_attempted' });
    expect(e.runOf(id).status).toBe('running');
    expect((await e.status(id)).executionStatus).toBe('waiting');
  });

  it('run cancelled (customer Cancel) -> the step resumes and fails terminal cancelled', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    e.listen();
    expect(await cancelExtraction(ctx, e.runOf(id).id, { store: ct.store })).toBe('cancelled');
    expect(await e.delivered()).toEqual(['resume_enqueued']);
    await e.pump();
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:cancelled:user_cancelled' });
    expect(e.consumed).toEqual([]);
  });
});

// =====================================================================================================================
describe('H. timeout', () => {
  it("policy 'fail' (default): past the deadline the sweep wakes it; the step fails 'timeout'; the run is NOT killed", async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ awaitTimeoutSeconds: 600 });
    await e.pump();
    clock.ms = NOW.getTime() + 599_000;
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(0); // control: before the deadline
    clock.ms = NOW.getTime() + 600_000;
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(1);
    await e.pump();
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:timeout:running' });
    expect(e.runOf(id).status).toBe('running');
    expect(e.consumed).toEqual([]);
  });

  it("policy 'fail_and_cancel_run': the run is cancelled through the Control Tower, the step still fails 'timeout' (never success)", async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ awaitTimeoutSeconds: 600, onTimeout: 'fail_and_cancel_run' });
    await e.pump();
    clock.ms = NOW.getTime() + 601_000;
    await sweepSuspendedBrowserExtractions(e.resumeDeps);
    await e.pump();
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:timeout:running:run_cancelled' });
    expect(e.runOf(id)).toMatchObject({ status: 'cancelled', status_code: 'user_cancelled' });
  });

  it('an invalid timeout configuration is refused at build time', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ awaitTimeoutSeconds: 5 });
    await e.pump();
    expect(ct.runs()).toHaveLength(0);
    expect((await e.status(id)).executionStatus).not.toBe('completed');
  });
});

// =====================================================================================================================
describe('I. the internal event is a HINT, never an authority', () => {
  it('another tenant, a manual run, a forged "completed" for a running run: nothing resumes; the genuine one does', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    const run = e.runOf(id);
    // forged status: the run is still running - the re-read wins
    expect(await onRunTransition({ v: 1, organizationId: ORG, runId: run.id, status: 'completed', code: 'no_next_page' }, e.resumeDeps)).toBe('kept_suspended:running');
    // another company naming this run id: its own store has no such run
    expect(await onRunTransition({ v: 1, organizationId: ORG_OTHER, runId: run.id, status: 'completed', code: 'no_next_page' }, e.resumeDeps)).toBe('run_not_found');
    // a run whose correlation points at an execution of ANOTHER tenant
    const otherExec = await e.coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG_OTHER });
    const forged = { ...run, id: '00000000-0000-4000-8000-0000000000ff', submission_key: null, workflow_execution_id: otherExec.executionId, status: 'completed', status_code: 'no_next_page', member_id: 'ACoAAAwfAwait0000099' };
    ct.db.t.salesnav_extraction_runs.push(forged);
    expect(await onRunTransition({ v: 1, organizationId: ORG, runId: forged.id, status: 'completed', code: null }, e.resumeDeps)).toBe('tenant_mismatch');
    // a manual run
    const manual = { ...run, id: '00000000-0000-4000-8000-0000000000fe', submission_source: 'manual', workflow_execution_id: null, workflow_step_id: null, submission_key: null, status: 'completed', status_code: 'no_next_page', member_id: 'ACoAAAwfAwait0000098' };
    ct.db.t.salesnav_extraction_runs.push(manual);
    expect(await onRunTransition({ v: 1, organizationId: ORG, runId: manual.id, status: 'completed', code: null }, e.resumeDeps)).toBe('not_workflow');
    await e.pump();
    expect((await e.status(id)).executionStatus).toBe('waiting');
    // failing control: the genuine transition resumes it
    expect(await closeSalesNavRun(ctx, { runId: run.id, status: 'completed', code: 'no_next_page' }, ct.store)).toBe('ok');
    expect(ct.runs().filter((r) => r.id === run.id).map((r) => r.status)).toEqual(['completed']);
    expect(await onRunTransition({ v: 1, organizationId: ORG, runId: run.id, status: 'completed', code: 'no_next_page' }, e.resumeDeps)).toBe('resume_enqueued');
  });

  it('no listener installed (the domain runtime disabled): a store transition emits nothing and changes nothing', async () => {
    const ct = await controlTower();
    const seen: unknown[] = [];
    // control: with a listener the same store write IS reported
    setRunTransitionListener((ev) => { seen.push(ev); });
    await bindSalesNavMember(ctx, 'extension', M1, { table: ct.db.table });
    ct.db.t.salesnav_extraction_runs.push({ id: 'r-plain', organization_id: ORG, status: 'running', member_id: M1, transport: 'extension' });
    expect(await closeSalesNavRun(ctx, { runId: 'r-plain', status: 'cancelled', code: 'user_cancelled' }, ct.store)).toBe('ok');
    expect(seen).toEqual([{ v: 1, organizationId: ORG, runId: 'r-plain', status: 'cancelled', code: 'user_cancelled' }]);
    setRunTransitionListener(null);
    ct.db.t.salesnav_extraction_runs.push({ id: 'r-plain2', organization_id: ORG, status: 'running', member_id: M1, transport: 'extension' });
    expect(await closeSalesNavRun(ctx, { runId: 'r-plain2', status: 'cancelled', code: 'user_cancelled' }, ct.store)).toBe('ok');
    expect(seen).toHaveLength(1);
    // a throwing listener never reaches the store write
    setRunTransitionListener(() => { throw new Error('listener fault'); });
    ct.db.t.salesnav_extraction_runs.push({ id: 'r-plain3', organization_id: ORG, status: 'running', member_id: M1, transport: 'extension' });
    expect(await closeSalesNavRun(ctx, { runId: 'r-plain3', status: 'cancelled', code: 'user_cancelled' }, ct.store)).toBe('ok');
  });
});

// =====================================================================================================================
describe('J. a retry-safe submission refusal is RETRIED, not suppressed', () => {
  it('bx_submit throws RetryableSubmissionError once; the queue retry submits again and the workflow suspends on the run (on 69eefa570 the fingerprint suppressed the retry: no run)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    let n = 0;
    const prod = createProductionBrowserExtractionHooks({ deps: { engine: () => ct.deps } });
    const e = engine(ct, { clock, submitOverride: async (c) => {
      n += 1;
      if (n === 1) throw new RetryableSubmissionError('entitlement_unavailable');
      return prod.submit(c);
    } });
    const id = await e.startWorkflow();
    await e.pump();
    expect(ct.runs()).toHaveLength(0);
    const entry = (await e.queue.listByExecution(id))[0];
    expect(entry.status).toBe('queued'); // retry scheduled (failed ack) - not consumed
    await e.queue.retry({ queueEntryId: entry.queueEntryId, runAtIso: new Date(Date.now() - 1000).toISOString() });
    await e.pump();
    expect(n).toBe(2);
    expect(ct.runs()).toHaveLength(1);
    expect((await e.status(id)).executionStatus).toBe('waiting');
  });
});
