/**
 * Round 4 review fixes (Agent B, 2026-11-29) R-1..R-4, over the same synthetic EXISTING-engine harness as
 * workflowAwaitBrowserExtraction.test.ts. Each scenario is RED on cbdebd64a (named per test) and has a control.
 *
 *   R-1  a queue claim never reopens a decided execution (workflow cancel / timeout, then a pending/late continuation)
 *   R-2  the claimed-lease hand-over applies ONLY to builders that opt in (browser_extraction); other registry types
 *        keep the 69eefa570 path (no_action_needed on claim)
 *   R-3  a wake-up never depends on a retained queue row (compactor pruned it): resume + deadline still work
 *   R-4  a lost replay_checkpoint_id bump does not hide the suspension marker
 */
import { createInMemoryExecutionQueue } from '../../services/orchestration/distributed/distributedExecutionQueue';
import { readSuspensionMarker } from '../../services/orchestration/recovery/stepSuspension';
import { cancelBrowserExtractionWorkflow, sweepSuspendedBrowserExtractions } from '../../services/orchestration/distributed/domain/production/browserExtractionResumeService';
import { setRunTransitionListener } from '../../services/orchestration/distributed/domain/browserExtractionRunEvents';
import { closeSalesNavRun } from '../../services/salesNav/store';
import { controlTower, ctx, engine, NOW, ORG, quiet } from '../helpers/workflowAwaitHarness';
import { createInMemoryExecutionStore } from '../../services/threadRuntime/executionStore';

afterEach(() => setRunTransitionListener(null));

type E = ReturnType<typeof engine>;
async function continuationBuilt(e: E, id: string) {
  const entry = (await e.queue.listByExecution(id)).find((q) => q.kind === 'execution_continuation' && q.status === 'queued')!;
  const execution = (await e.store.getExecution(id))!;
  const steps = await e.builders.buildSteps({ execution, restored: null, queueEntry: entry });
  const context = await e.builders.buildContext({ execution, restored: null, queueEntry: entry });
  return { entry, steps, context };
}
async function claimAndRecover(e: E, id: string, built: { steps: any[]; context: unknown }) {
  const lease = await e.store.acquireLease({ executionId: id, workerId: 'w-late', durationMs: 60_000 });
  return e.recovery.recoverExecution({ executionId: id, workerId: 'w-late', steps: built.steps, context: built.context,
    claimedLeaseId: lease!.leaseId, resumeSuspended: true });
}

// =====================================================================================================================
describe('R-1. a queue claim never reopens a decided execution', () => {
  it('workflow cancelled while a continuation is pending: claiming it does nothing (RED on cbdebd64a: resurrected -> completed, consumed)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(1);
    const built = await continuationBuilt(e, id); // C1 built while the execution is still waiting
    expect(await cancelBrowserExtractionWorkflow({ organizationId: ORG, executionId: id }, e.resumeDeps)).toMatchObject({ workflow: 'cancelled' });
    const r = await claimAndRecover(e, id, built);
    expect(r.status).toBe('no_action_needed');
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:cancelled:workflow_cancelled' });
    await e.pump(); // and through the runner: still nothing
    expect((await e.status(id)).executionStatus).toBe('failed');
    expect(e.consumed).toEqual([]);
  });

  it('failing control: the SAME claim without the cancel resumes and completes the workflow', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    await sweepSuspendedBrowserExtractions(e.resumeDeps);
    const r = await claimAndRecover(e, id, await continuationBuilt(e, id));
    expect(r.status).toBe('recovered');
    expect((await e.status(id)).executionStatus).toBe('completed');
    expect(e.consumed).toHaveLength(1);
  });

  it('timed out, then the run completes and a late continuation is claimed: stays failed timeout (RED on cbdebd64a: reopened -> completed)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow({ awaitTimeoutSeconds: 600 });
    await e.pump();
    clock.ms = NOW.getTime() + 601_000;
    await sweepSuspendedBrowserExtractions(e.resumeDeps);
    const late = await continuationBuilt(e, id); // a claim built before the timeout pass lands
    await e.pump(); // C1: timeout
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:timeout:running' });
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(0); // not suspended any more
    const r = await claimAndRecover(e, id, late);
    expect(r.status).toBe('no_action_needed');
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:timeout:running' });
    expect(e.consumed).toEqual([]);
  });
});

// =====================================================================================================================
describe('R-2. the hand-over is opt-in per builder', () => {
  const counter = (optIn: boolean) => {
    const ran = { n: 0 };
    const builder = {
      workflowType: 'content_generation', name: `test_content_${optIn}`,
      // N-1: the opt-in travels WITH the built steps (WorkflowStepBuilderOutput.runsClaimedExecutions)
      async build() { return { steps: [{ id: 'cg1', phase: 'generation', async run() { ran.n += 1; } }], context: {}, ...(optIn ? { runsClaimedExecutions: true } : {}) }; },
    };
    return { ran, builder };
  };
  async function start(e: E) {
    const exec = await e.coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG });
    await e.queue.enqueue({ executionId: exec.executionId, companyId: ORG, kind: 'execution_start',
      payload: { schemaVersion: 1, workflowType: 'content_generation', executionId: exec.executionId, companyId: ORG } });
    return exec.executionId;
  }

  it('a registry type that did NOT opt in keeps the 69eefa570 path: claimed -> no step, still pending (RED on cbdebd64a: ran + completed)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const { ran, builder } = counter(false);
    const e = engine(ct, { clock, extraBuilders: [builder] });
    const id = await start(e);
    await e.pump();
    expect(ran.n).toBe(0);
    expect((await e.status(id)).executionStatus).toBe('pending');
  });

  it('failing control: the same builder OPTED IN runs once and completes; browser_extraction (opted in) still suspends', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const { ran, builder } = counter(true);
    const e = engine(ct, { clock, extraBuilders: [builder] });
    const id = await start(e);
    const bx = await e.startWorkflow();
    await e.pump();
    expect(ran.n).toBe(1);
    expect((await e.status(id)).executionStatus).toBe('completed');
    expect((await e.status(bx)).executionStatus).toBe('waiting');
  });
});

// =====================================================================================================================
describe('R-3. waking never depends on a retained queue row', () => {
  it('the queue was pruned (compactor): the completion still resumes the workflow (RED on cbdebd64a: payload_missing forever)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const store = createInMemoryExecutionStore();
    const before = engine(ct, { clock, store });
    const id = await before.startWorkflow();
    await before.pump();
    const after = engine(ct, { clock, store, queue: createInMemoryExecutionQueue({ telemetry: quiet }) }); // every row pruned
    await closeSalesNavRun(ctx, { runId: before.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect(await sweepSuspendedBrowserExtractions(after.resumeDeps)).toMatchObject({ woken: 1, outcomes: { resume_enqueued: 1 } });
    await after.pump();
    expect((await after.status(id)).executionStatus).toBe('completed');
    expect(after.consumed.map((c) => c.executionId)).toEqual([id]);
    // the rebuilt continuation carries settings + ids only: no list URL, no user
    const payload = JSON.stringify((await after.queue.listByExecution(id))[0].payload);
    expect(payload).not.toMatch(/linkedin\.com|user-await/);
  });

  it('pruned queue + deadline passed: the step still fails timeout (never stranded)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const store = createInMemoryExecutionStore();
    const before = engine(ct, { clock, store });
    const id = await before.startWorkflow({ awaitTimeoutSeconds: 600, onTimeout: 'fail_and_cancel_run' });
    await before.pump();
    const after = engine(ct, { clock, store, queue: createInMemoryExecutionQueue({ telemetry: quiet }) });
    clock.ms = NOW.getTime() + 601_000;
    expect((await sweepSuspendedBrowserExtractions(after.resumeDeps)).woken).toBe(1);
    await after.pump();
    expect(await after.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: 'terminal:bx_await:timeout:running:run_cancelled' });
    expect(before.runOf(id).status).toBe('cancelled'); // the settings (onTimeout) survived in the marker
  });
});

// =====================================================================================================================
describe('R-4. a lost replay_checkpoint_id bump does not hide the marker', () => {
  it('the pointer still names the PREVIOUS checkpoint: the suspension is read, the reconciler leaves it, the completion resumes it (RED on cbdebd64a)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await e.startWorkflow();
    await e.pump();
    const cps = await e.store.listCheckpoints(id);
    expect(cps.length).toBeGreaterThanOrEqual(2);
    await e.store.updateExecution(id, { replayCheckpointId: cps[cps.length - 2].checkpointId }); // the bump was lost
    const exec = (await e.store.getExecution(id))!;
    expect(await readSuspensionMarker(e.store, exec)).toMatchObject({ checkpointId: cps[cps.length - 1].checkpointId, marker: { stepId: 'bx_await' } });
    await new Promise((r) => setTimeout(r, 80));
    expect((await e.reconciler.detect({ limit: 10 })).map((f) => f.executionId)).not.toContain(id);
    await closeSalesNavRun(ctx, { runId: e.runOf(id).id, status: 'completed', code: 'no_next_page' }, ct.store);
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).woken).toBe(1);
    await e.pump();
    expect((await e.status(id)).executionStatus).toBe('completed');
  });
});
