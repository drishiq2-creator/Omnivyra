/**
 * Round 4 re-review fixes (Agent B, 2026-11-29): N-1 and N-3. RED on 24dfcc82e (named per test), each with a control.
 *
 *   N-1  the hand-over decision is per entry with NO shared state: two claims interleaved at maxConcurrency 2 (one
 *        browser_extraction, one non-opted type) - the browser_extraction execution runs (never stranded 'pending'),
 *        the other gets no hand-over; a claim's lease nothing took over is released at once.
 *   N-3  the suspension marker is not chosen by one checkpoint's position (worker clock skew): the earliest deadline
 *        wins, contradictory markers read 'contradictory', a completed step's marker is ignored.
 */
import { readSuspensionMarker } from '../../services/orchestration/recovery/stepSuspension';
import { createInMemoryExecutionStore } from '../../services/threadRuntime/executionStore';
import { setRunTransitionListener } from '../../services/orchestration/distributed/domain/browserExtractionRunEvents';
import { controlTower, engine, NOW, ORG } from '../helpers/workflowAwaitHarness';

afterEach(() => setRunTransitionListener(null));

// =====================================================================================================================
describe('N-1. the hand-over decision cannot come from another entry', () => {
  it('maxConcurrency 2, the non-opted build lands between the browser_extraction build and its decision: bx still runs (RED on 24dfcc82e: stranded pending)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const ran = { n: 0 };
    const other = {
      workflowType: 'content_generation', name: 'test_content_not_opted',
      async build() { return { steps: [{ id: 'cg1', phase: 'generation', async run() { ran.n += 1; } }], context: {} }; },
    };
    const e = engine(ct, { clock, extraBuilders: [other] });
    const bx = await e.startWorkflow();
    const cgExec = await e.coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG });
    await e.queue.enqueue({ executionId: cgExec.executionId, companyId: ORG, kind: 'execution_start',
      payload: { schemaVersion: 1, workflowType: 'content_generation', executionId: cgExec.executionId, companyId: ORG } });
    // force the interleaving: bx's decision waits until the OTHER entry has been built by the same bridge
    const real = e.builders;
    let otherBuilt!: () => void;
    const otherDone = new Promise<void>((r) => { otherBuilt = r; });
    const interleaved = {
      ...real,
      async buildSteps(i: any) { const s = await real.buildSteps(i); if (i.queueEntry.executionId === cgExec.executionId) otherBuilt(); return s; },
      async buildContext(i: any) { const c = await real.buildContext(i); if (i.queueEntry.executionId === bx) await otherDone; return c; },
    };
    await e.pump({ builders: interleaved as never, maxConcurrency: 2 });
    expect((await e.status(bx)).executionStatus).toBe('waiting'); // ran: submitted + suspended
    expect(e.runOf(bx)).toBeTruthy();
    expect(ran.n).toBe(0);                                         // the non-opted type got no hand-over
    expect((await e.status(cgExec.executionId)).executionStatus).toBe('pending');
    // the non-opted claim's lease is released at once (it used to block re-claims until expiry)
    const lease = await e.store.currentLease(cgExec.executionId);
    expect(lease === null || lease.released).toBe(true);
  });

  it('failing control: without the interleaving (maxConcurrency 1) the same two entries give the same outcome', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const ran = { n: 0 };
    const other = { workflowType: 'content_generation', name: 'test_content_not_opted',
      async build() { return { steps: [{ id: 'cg1', phase: 'generation', async run() { ran.n += 1; } }], context: {} }; } };
    const e = engine(ct, { clock, extraBuilders: [other] });
    const bx = await e.startWorkflow();
    await e.pump();
    expect((await e.status(bx)).executionStatus).toBe('waiting');
    expect(ran.n).toBe(0);
  });
});

// =====================================================================================================================
describe('N-3. the marker is not picked by one checkpoint position', () => {
  const marker = (over: Record<string, unknown>) => ({ awaitingExternal: {
    v: 1, stepId: 'bx_await', ref: { type: 'salesnav_run', runId: 'run-1' }, lastObserved: 'running',
    suspendedAt: '2026-11-29T12:00:00.000Z', deadlineAt: '2026-11-30T12:00:00.000Z', resume: { awaitTimeoutSeconds: 86400 }, ...over } });
  async function waitingWith(cps: Array<{ takenAt: string; progress: Record<string, unknown> | null; completed?: string[] }>) {
    const store = createInMemoryExecutionStore();
    await store.createExecution({ executionId: 'e-n3', runtimeSessionId: 'rs', threadId: 't', companyId: ORG, orchestrationPhase: 'persistence',
      executionStatus: 'waiting', executionOwner: null, retryCount: 0, recoveryState: 'idle', startedAt: NOW.toISOString(),
      heartbeatAt: null, completedAt: null, failureReason: null, replayCheckpointId: null });
    let i = 0;
    for (const c of cps) {
      await store.recordCheckpoint({ checkpointId: `cp-${++i}`, executionId: 'e-n3', takenAt: c.takenAt, phase: 'persistence',
        completedNodeOperationIds: c.completed ?? ['bx_submit'], pendingNodeOperationIds: ['bx_await'], pendingTopologyMutationIds: [],
        recoveryProgress: c.progress, replayContinuity: null });
    }
    return { store, exec: (await store.getExecution('e-n3'))! };
  }

  it('a skewed clock makes the OLDER marker sort newest: the earliest deadline still wins (RED on 24dfcc82e: later deadline)', async () => {
    const { store, exec } = await waitingWith([
      // written second, by a worker whose clock is BEHIND: re-suspension with the true (earlier) deadline
      { takenAt: '2026-11-29T11:00:00.000Z', progress: marker({ deadlineAt: '2026-11-30T10:00:00.000Z' }) },
      // written first, by a worker whose clock is AHEAD (first look: deadline from "now")
      { takenAt: '2026-11-29T13:00:00.000Z', progress: marker({ deadlineAt: '2026-11-30T13:00:00.000Z', ref: { type: 'salesnav_run', runId: null } }) },
    ]);
    const sus = await readSuspensionMarker(store, exec);
    expect(sus).toMatchObject({ marker: { stepId: 'bx_await', deadlineAt: '2026-11-30T10:00:00.000Z', ref: { runId: 'run-1' } } });
  });

  it('contradictory markers (two pending steps, or two run ids) read contradictory (M-1: distinct from a transient unreadable) - never a guess (RED on 24dfcc82e)', async () => {
    const steps = await waitingWith([
      { takenAt: '2026-11-29T11:00:00.000Z', progress: marker({ stepId: 'bx_await' }) },
      { takenAt: '2026-11-29T12:00:00.000Z', progress: marker({ stepId: 'other_await' }) },
    ]);
    expect(await readSuspensionMarker(steps.store, steps.exec)).toBe('contradictory');
    const runs = await waitingWith([
      { takenAt: '2026-11-29T11:00:00.000Z', progress: marker({ ref: { type: 'salesnav_run', runId: 'run-1' } }) },
      { takenAt: '2026-11-29T12:00:00.000Z', progress: marker({ ref: { type: 'salesnav_run', runId: 'run-2' } }) },
    ]);
    expect(await readSuspensionMarker(runs.store, runs.exec)).toBe('contradictory');
  });

  it('failing control: the marker of a COMPLETED step is ignored, a single marker reads as-is', async () => {
    const done = await waitingWith([
      { takenAt: '2026-11-29T11:00:00.000Z', progress: marker({ stepId: 'first_await' }) },
      { takenAt: '2026-11-29T12:00:00.000Z', progress: marker({}), completed: ['bx_submit', 'first_await'] },
    ]);
    expect(await readSuspensionMarker(done.store, done.exec)).toMatchObject({ checkpointId: 'cp-2', marker: { stepId: 'bx_await' } });
    const one = await waitingWith([{ takenAt: '2026-11-29T12:00:00.000Z', progress: marker({}) }]);
    expect(await readSuspensionMarker(one.store, one.exec)).toMatchObject({ marker: { deadlineAt: '2026-11-30T12:00:00.000Z' } });
  });
});
