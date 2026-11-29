/**
 * Round 4 final review (Agent B, 2026-11-29): M-1 and M-2. RED on 435ee6677 where named, each with a control.
 *
 *   M-1  a PERMANENT marker contradiction fails the execution terminal through the sweep, exactly once (never a wedge,
 *        never success); a TRANSIENT read failure leaves it waiting.
 *   M-2  the opt-in travels on each step object: a wrapper that copies the array still hands over; a wrapper that
 *        injects a foreign (or re-created) step does not (fail closed).
 */
import { readSuspensionMarker, SUSPENSION_CONTRADICTION_REASON } from '../../services/orchestration/recovery/stepSuspension';
import { sweepSuspendedBrowserExtractions } from '../../services/orchestration/distributed/domain/production/browserExtractionResumeService';
import { setRunTransitionListener } from '../../services/orchestration/distributed/domain/browserExtractionRunEvents';
import { controlTower, engine, NOW, ORG } from '../helpers/workflowAwaitHarness';

afterEach(() => setRunTransitionListener(null));

const marker = (stepId: string) => ({ awaitingExternal: {
  v: 1, stepId, ref: { type: 'salesnav_run', runId: 'run-1' }, lastObserved: 'running',
  suspendedAt: NOW.toISOString(), deadlineAt: new Date(NOW.getTime() + 3_600_000).toISOString(), resume: {} } });

async function planted(e: ReturnType<typeof engine>, stepIds: string[]): Promise<string> {
  const exec = await e.coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG, workerId: 'w0' });
  await e.coord.transition({ executionId: exec.executionId, to: 'running' });
  let i = 0;
  for (const id of stepIds) {
    await e.store.recordCheckpoint({ checkpointId: `cp-m1-${exec.executionId}-${++i}`, executionId: exec.executionId,
      takenAt: new Date(NOW.getTime() + i).toISOString(), phase: 'persistence', completedNodeOperationIds: ['bx_submit'],
      pendingNodeOperationIds: stepIds, pendingTopologyMutationIds: [], recoveryProgress: marker(id), replayContinuity: null });
  }
  await e.coord.transition({ executionId: exec.executionId, to: 'waiting' });
  return exec.executionId;
}

// =====================================================================================================================
describe('M-1. a permanent marker contradiction is failed terminal, a transient read failure is not', () => {
  it('two contradictory markers: concurrent sweeps fail it terminal EXACTLY once (RED on 435ee6677: stays waiting, "unreadable" forever)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await planted(e, ['bx_await', 'other_await']);
    expect(await readSuspensionMarker(e.store, (await e.store.getExecution(id))!)).toBe('contradictory');
    const [a, b] = await Promise.all([sweepSuspendedBrowserExtractions(e.resumeDeps), sweepSuspendedBrowserExtractions(e.resumeDeps)]);
    expect((a.outcomes.failed_contradiction ?? 0) + (b.outcomes.failed_contradiction ?? 0)).toBe(1);
    expect(await e.status(id)).toMatchObject({ executionStatus: 'failed', failureReason: SUSPENSION_CONTRADICTION_REASON });
    // and it stays decided: a later sweep / claim changes nothing, nothing ever reports success
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).outcomes.failed_contradiction ?? 0).toBe(0);
    expect((await e.status(id)).executionStatus).toBe('failed');
  });

  it('failing control: a TRANSIENT read failure (the checkpoint read throws) leaves the execution waiting', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const id = await planted(e, ['bx_await']);
    const flaky = new Proxy(e.store, { get(t: any, p) { return p === 'listCheckpoints' ? async () => { throw new Error('socket hang up'); } : t[p]; } });
    const r = await sweepSuspendedBrowserExtractions({ ...e.resumeDeps, executionStore: flaky as never });
    expect(r.outcomes).toEqual({ unreadable: 1 });
    expect((await e.status(id)).executionStatus).toBe('waiting');
    // and with the store answering again, the same single marker is a normal suspension (not failed)
    expect((await sweepSuspendedBrowserExtractions(e.resumeDeps)).outcomes.failed_contradiction ?? 0).toBe(0);
    expect((await e.status(id)).executionStatus).toBe('waiting');
  });
});

// =====================================================================================================================
describe('M-2. the opt-in survives a copied steps array, never a foreign step', () => {
  it('a stepBuilders wrapper that COPIES the array still hands over: the browser_extraction start runs (RED on 435ee6677: stranded pending)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    const e = engine(ct, { clock });
    const bx = await e.startWorkflow();
    const real = e.builders;
    const copying = { ...real, async buildSteps(i: any) { return [...(await real.buildSteps(i))]; } };
    await e.pump({ builders: copying as never });
    expect((await e.status(bx)).executionStatus).toBe('waiting');
    expect(e.runOf(bx)).toBeTruthy();
  });

  it('failing control: a wrapper that injects a FOREIGN step (or re-creates a step) gets no hand-over (fail closed)', async () => {
    const ct = await controlTower(); const clock = { ms: NOW.getTime() };
    let foreignRan = 0;
    const e = engine(ct, { clock });
    const bx = await e.startWorkflow();
    const real = e.builders;
    const injecting = { ...real, async buildSteps(i: any) {
      return [{ id: 'foreign', phase: 'precheck', async run() { foreignRan += 1; } }, ...(await real.buildSteps(i))];
    } };
    await e.pump({ builders: injecting as never });
    expect(foreignRan).toBe(0);
    expect((await e.status(bx)).executionStatus).toBe('pending');
    expect(ct.runs()).toHaveLength(0);
    const e2 = engine(ct, { clock });
    const bx2 = await e2.startWorkflow();
    const recreating = { ...e2.builders, async buildSteps(i: any) { return (await e2.builders.buildSteps(i)).map((st: any) => ({ ...st })); } };
    await e2.pump({ builders: recreating as never });
    expect((await e2.status(bx2)).executionStatus).toBe('pending');
  });
});
