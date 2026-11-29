/**
 * Round 4 gate (Agent B, 2026-11-29): the runner hands the queue claim's lease to the recovery coordinator ONLY for
 * steps built by the REGISTRY bridge (runsClaimedExecutions) and only when steps exist. Every other builder - the
 * boot no-op builders of the cron / nextjs_server processes (bootWireDistributedRuntime.noopStepBuilders), or any
 * caller-supplied builders - keeps the 69eefa570 behaviour EXACTLY: a freshly claimed execution is left untouched
 * (no_action_needed), so a process with ENABLE_DISTRIBUTED_EXECUTION_RUNTIME on and NO activated domain runtime never
 * runs, completes or fails an existing thread_runtime execution.
 *
 * Fail-on-head-before-gate: on 5694f5e99 tests 1 and 2 FAIL (the no-op builders COMPLETE the pending execution with
 * zero steps; the unflagged step runs). On 69eefa570 tests 1 and 2 pass (the base behaviour they pin).
 */
import { createInMemoryExecutionStore } from '../../services/threadRuntime/executionStore';
import { createDurableExecutionCoordinator } from '../../services/threadRuntime/durableExecutionCoordinator';
import { createExecutionCheckpointManager } from '../../services/threadRuntime/executionCheckpointManager';
import { createExecutionLeaseGovernor } from '../../services/threadRuntime/executionLeaseGovernor';
import { createResumableWorkflowEngine } from '../../services/threadRuntime/resumableWorkflowEngine';
import { createExecutionIdempotencyGovernor } from '../../services/threadRuntime/executionIdempotencyGovernor';
import { createCheckpointRestorationEngine } from '../../services/orchestration/recovery/checkpointRestorationEngine';
import { createLeaseRecoveryGovernor } from '../../services/orchestration/recovery/leaseRecoveryGovernor';
import { createStaleExecutionReconciler } from '../../services/orchestration/recovery/staleExecutionReconciler';
import { createReplayContinuationEngine } from '../../services/orchestration/recovery/replayContinuationEngine';
import { createExecutionRecoveryCoordinator } from '../../services/orchestration/recovery/executionRecoveryCoordinator';
import { createInMemoryExecutionQueue } from '../../services/orchestration/distributed/distributedExecutionQueue';
import { createDistributedWorkerCoordinator } from '../../services/orchestration/distributed/distributedWorkerCoordinator';
import { createExecutionClaimingEngine } from '../../services/orchestration/distributed/executionClaimingEngine';
import { createDistributedExecutionRunner } from '../../services/orchestration/distributed/distributedExecutionRunner';
import { buildDistributedRunnerStepBuilders } from '../../services/orchestration/distributed/distributedWorkflowExecutionBridge';
import { createWorkflowStepRegistry } from '../../services/orchestration/distributed/workflowStepRegistry';

const quiet = { emit: () => undefined };
const ORG = '00000000-0000-4000-8000-0000000000ab';

async function world() {
  const store = createInMemoryExecutionStore();
  const coord = createDurableExecutionCoordinator({ store });
  const checkpoints = createExecutionCheckpointManager({ store });
  const leaseGov = createExecutionLeaseGovernor({ store });
  const restoration = createCheckpointRestorationEngine({ store, telemetry: quiet });
  const leaseRecovery = createLeaseRecoveryGovernor({ store, leaseGovernor: leaseGov, telemetry: quiet });
  const reconciler = createStaleExecutionReconciler({ store, coordinator: coord, telemetry: quiet });
  const replay = createReplayContinuationEngine({
    workflowEngine: createResumableWorkflowEngine({ coordinator: coord, checkpointManager: checkpoints }),
    idempotencyGovernor: createExecutionIdempotencyGovernor(), checkpointRestorationEngine: restoration, coordinator: coord, telemetry: quiet,
  } as never);
  const recovery = createExecutionRecoveryCoordinator({ reconciler, leaseGovernor: leaseRecovery, restoration, replayEngine: replay, durableExecution: coord, telemetry: quiet } as never);
  const queue = createInMemoryExecutionQueue({ telemetry: quiet });
  const workers = createDistributedWorkerCoordinator({ telemetry: quiet });
  const claiming = createExecutionClaimingEngine({ queue, workerCoordinator: workers, leaseGovernor: leaseRecovery, durableExecution: coord, telemetry: quiet });
  const runner = createDistributedExecutionRunner({ claimingEngine: claiming, recoveryCoordinator: recovery, queue, workerCoordinator: workers, leaseGovernor: leaseRecovery, telemetry: quiet } as never);
  await workers.register({ workerId: 'w1', workerKind: 'cron', capabilities: [{ name: 'recovery_scheduling' }] });
  const exec = await coord.start({ runtimeSessionId: 'rs', threadId: 't', companyId: ORG });
  await queue.enqueue({ executionId: exec.executionId, companyId: ORG, kind: 'execution_start',
    payload: { schemaVersion: 1, workflowType: 'content_generation', executionId: exec.executionId, companyId: ORG } });
  const status = async () => (await coord.get(exec.executionId))!.executionStatus;
  const run = (builders: any) => runner.runLoop({ workerId: 'w1', builders, maxIterations: 3, idleDelayMs: 0 });
  return { coord, queue, exec, status, run, store, restoration };
}

describe('the claimed-lease hand-over is gated to registry-built steps', () => {
  it('1. the boot NO-OP builders (cron / nextjs_server shape): a pending execution stays pending - nothing completed', async () => {
    const w = await world();
    // exactly bootWireDistributedRuntime.noopStepBuilders()
    await w.run({ buildSteps: async () => [], buildContext: async () => ({}) });
    expect(await w.status()).toBe('pending');
    expect((await w.coord.get(w.exec.executionId))!.completedAt).toBeNull();
  });

  it('2. caller-supplied builders WITHOUT the flag: the step does not run (69eefa570 behaviour)', async () => {
    const w = await world();
    let ran = 0;
    await w.run({ buildSteps: async () => [{ id: 's1', phase: 'generation', async run() { ran += 1; } }], buildContext: async () => ({}) });
    expect(ran).toBe(0);
    expect(await w.status()).toBe('pending');
  });

  it('3. failing control: the SAME builders flagged runsClaimedExecutions run the step and complete the execution', async () => {
    const w = await world();
    let ran = 0;
    await w.run({ runsClaimedExecutions: true, buildSteps: async () => [{ id: 's1', phase: 'generation', async run() { ran += 1; } }], buildContext: async () => ({}) });
    expect(ran).toBe(1);
    expect(await w.status()).toBe('completed');
  });

  it('4. flagged but ZERO steps (a suppressed / empty build): still never completes the execution', async () => {
    const w = await world();
    await w.run({ runsClaimedExecutions: true, buildSteps: async () => [], buildContext: async () => ({}) });
    expect(await w.status()).toBe('pending');
  });

  it('5. only the registry bridge carries the flag; with no registered builder for the type it builds nothing (NO_BUILDER -> retry), never runs', async () => {
    const registry = createWorkflowStepRegistry({ telemetry: quiet });
    const bridge = buildDistributedRunnerStepBuilders({ registry, telemetry: quiet } as never);
    expect(bridge.runsClaimedExecutions).toBe(true);
    const w = await world();
    await w.run(buildDistributedRunnerStepBuilders({
      registry,
      hydrator: require('../../services/orchestration/distributed/queuePayloadHydrator').createQueuePayloadHydrator({ durableExecution: w.coord, checkpointRestoration: w.restoration, telemetry: quiet }),
      telemetry: quiet,
    } as never));
    expect(await w.status()).toBe('pending');
    expect((await w.queue.listByExecution(w.exec.executionId))[0].status).toBe('queued'); // build failed -> retry scheduled
  });
});
