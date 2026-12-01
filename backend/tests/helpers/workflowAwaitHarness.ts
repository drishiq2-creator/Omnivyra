/**
 * Round 4 (Agent B): the synthetic harness of workflowAwaitBrowserExtraction.test.ts - the EXISTING engine (fresh
 * in-memory thread_runtime stores, runner, claiming engine, recovery coordinator, replay engine, step registry +
 * the browser_extraction builder) over the Control Tower's fake 073 store + 020 lease double. Not a test file.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createInMemoryExecutionStore, setDefaultExecutionStore, type ExecutionStore } from '../../services/threadRuntime/executionStore';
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
import { createInMemoryExecutionQueue, type DistributedExecutionQueue } from '../../services/orchestration/distributed/distributedExecutionQueue';
import { createDistributedWorkerCoordinator } from '../../services/orchestration/distributed/distributedWorkerCoordinator';
import { createExecutionClaimingEngine } from '../../services/orchestration/distributed/executionClaimingEngine';
import { createDistributedExecutionRunner } from '../../services/orchestration/distributed/distributedExecutionRunner';
import { buildDistributedRunnerStepBuilders } from '../../services/orchestration/distributed/distributedWorkflowExecutionBridge';
import { createQueuePayloadHydrator } from '../../services/orchestration/distributed/queuePayloadHydrator';
import { createExecutionPayloadGovernor } from '../../services/orchestration/distributed/executionPayloadGovernor';
import { createQueueCheckpointContinuityCoordinator } from '../../services/orchestration/distributed/queueCheckpointContinuityCoordinator';
import { createWorkflowStepRegistry } from '../../services/orchestration/distributed/workflowStepRegistry';
import { createBrowserExtractionWorkflowStepBuilder } from '../../services/orchestration/distributed/domain/browserExtractionWorkflowStepBuilder';
import { createProductionBrowserExtractionHooks } from '../../services/orchestration/distributed/domain/production/productionBrowserExtractionHooks';
import {
  onRunTransition, type BrowserExtractionResumeDeps,
} from '../../services/orchestration/distributed/domain/production/browserExtractionResumeService';
import { setRunTransitionListener } from '../../services/orchestration/distributed/domain/browserExtractionRunEvents';
import type { BrowserExtractionResultRef, BrowserExtractionServiceHooks } from '../../services/orchestration/distributed/domain/domainWorkflowTypes';
import { cancelExtraction, readExtractionExecution } from '../../services/automationControlPlane/executionLifecycle';
import type { EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from './salesNavFakeDb';
import { leaseRpc } from './salesNavLeaseFake';

export const ORG = 'org-await';
export const ORG_OTHER = 'org-await-other';
export const USER = 'user-await-1';
export const USER2 = 'user-await-2';
export const M1 = 'ACoAAAwfAwait0000001';
export const M2 = 'ACoAAAwfAwait0000002';
export const LIST = 'https://www.linkedin.com/sales/lists/people/90090';
export const LIST2 = 'https://www.linkedin.com/sales/lists/people/90091';
export const NOW = new Date('2026-11-29T12:00:00Z');
export const ctx = { organizationId: ORG, initiatedBy: USER };
export const quiet = { emit: () => undefined };

// -- the Control Tower side (fake 073 store + lease double) -----------------------------------------------------------
export async function controlTower() {
  const db = fakeDb();
  let seq = 0;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count ?? 25, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER2 }, 'extension', M2, { table: db.table });
  const presence = { liveSessions: jest.fn(async () => [
    { userId: USER, product: 'salesnav' as string | null, lastSeenAt: NOW.toISOString() },
    { userId: USER2, product: 'salesnav' as string | null, lastSeenAt: NOW.toISOString() },
  ]) };
  const deps: EngineSelectionDeps = {
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: (async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => (g.allowed ? { allowed: true, reason: g.reason } : g)) as never,
    presence, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, membership: async () => true,
    newRunId: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, emit: jest.fn(async () => undefined),
  };
  return { db, store, deps, runs: () => db.t.salesnav_extraction_runs as Array<Record<string, any>> };
}
export type CT = Awaited<ReturnType<typeof controlTower>>;

// -- the EXISTING engine (fresh instances; the durable layer = store + queue, which survive a "restart") ------------
export function engine(ct: CT, opts: { store?: ExecutionStore; queue?: DistributedExecutionQueue; clock: { ms: number }; submitOverride?: BrowserExtractionServiceHooks['submit']; extraBuilders?: unknown[] }) {
  const store = opts.store ?? createInMemoryExecutionStore();
  setDefaultExecutionStore(store);
  const queue = opts.queue ?? createInMemoryExecutionQueue({ telemetry: quiet });
  const coord = createDurableExecutionCoordinator({ store });
  const checkpoints = createExecutionCheckpointManager({ store });
  const leaseGov = createExecutionLeaseGovernor({ store });
  const restoration = createCheckpointRestorationEngine({ store, telemetry: quiet });
  const leaseRecovery = createLeaseRecoveryGovernor({ store, leaseGovernor: leaseGov, telemetry: quiet });
  const reconciler = createStaleExecutionReconciler({ store, coordinator: coord, telemetry: quiet, heartbeatStaleMs: 50 });
  const replay = createReplayContinuationEngine({
    workflowEngine: createResumableWorkflowEngine({ coordinator: coord, checkpointManager: checkpoints }),
    idempotencyGovernor: createExecutionIdempotencyGovernor(), checkpointRestorationEngine: restoration,
    coordinator: coord, checkpointManager: checkpoints, telemetry: quiet,
  });
  const recovery = createExecutionRecoveryCoordinator({
    reconciler, leaseGovernor: leaseRecovery, restoration, replayEngine: replay, durableExecution: coord, executionStore: store, telemetry: quiet,
  });
  const workers = createDistributedWorkerCoordinator({ telemetry: quiet });
  const claiming = createExecutionClaimingEngine({ queue, workerCoordinator: workers, leaseGovernor: leaseRecovery, durableExecution: coord, telemetry: quiet });
  const runner = createDistributedExecutionRunner({ claimingEngine: claiming, recoveryCoordinator: recovery, queue, workerCoordinator: workers, leaseGovernor: leaseRecovery, telemetry: quiet } as never);

  const consumed: Array<{ executionId: string; ref: BrowserExtractionResultRef }> = [];
  const submits: string[] = [];
  const read = (c: { companyId: string; actingUserId: string; executionId: string; stepId: string }) =>
    readExtractionExecution({ organizationId: c.companyId, initiatedBy: c.actingUserId },
      { submission: { source: 'workflow', idempotencyKey: `${c.executionId}:${c.stepId}` } }, { store: ct.store, now: () => NOW });
  const prod = createProductionBrowserExtractionHooks({ deps: {
    engine: () => ct.deps, read: read as never,
    cancelRun: async (c, runId) => cancelExtraction({ organizationId: c.companyId, initiatedBy: c.actingUserId }, runId, { store: ct.store }),
  } });
  const hooks: BrowserExtractionServiceHooks = {
    ...prod,
    submit: async (c) => { submits.push(c.executionId); return (opts.submitOverride ?? prod.submit)(c); },
    consume: async (c, ref) => { consumed.push({ executionId: c.executionId, ref }); },
    now: () => opts.clock.ms,
  };
  const registry = createWorkflowStepRegistry({ telemetry: quiet });
  registry.register(createBrowserExtractionWorkflowStepBuilder({ serviceHooks: hooks }) as never);
  for (const b of opts.extraBuilders ?? []) registry.register(b as never);
  const builders = buildDistributedRunnerStepBuilders({
    registry,
    hydrator: createQueuePayloadHydrator({ durableExecution: coord, checkpointRestoration: restoration, telemetry: quiet }),
    governor: createExecutionPayloadGovernor({ registry, telemetry: quiet }),
    continuity: createQueueCheckpointContinuityCoordinator({ telemetry: quiet }),
    telemetry: quiet,
  });
  const resumeDeps: BrowserExtractionResumeDeps = {
    executionStore: store, queue,
    readRun: (org, runId) => readExtractionExecution({ organizationId: org, initiatedBy: null }, { runId }, { store: ct.store, now: () => NOW }),
    readBySubmission: (org, executionId) => readExtractionExecution({ organizationId: org, initiatedBy: null },
      { submission: { source: 'workflow', idempotencyKey: `${executionId}:bx_submit` } }, { store: ct.store, now: () => NOW }),
    cancelRun: (org, runId) => cancelExtraction({ organizationId: org, initiatedBy: null }, runId, { store: ct.store }),
    now: () => opts.clock.ms,
  };
  // THE internal event channel, with every delivery awaited by the test
  const deliveries: Promise<unknown>[] = [];
  const listen = () => setRunTransitionListener((e) => { const p = onRunTransition(e, resumeDeps); deliveries.push(p); return p; });
  const delivered = async () => { const all = await Promise.all(deliveries.splice(0)); return all; };

  let workerSeq = 0;
  async function pump(with_: { builders?: typeof builders; maxConcurrency?: number } = {}): Promise<void> {
    const workerId = `w-${++workerSeq}`;
    await workers.register({ workerId, workerKind: 'queue_worker', capabilities: [{ name: 'all' }] });
    await runner.runLoop({ workerId, builders: with_.builders ?? builders, maxIterations: 6, idleDelayMs: 0, maxConcurrency: with_.maxConcurrency ?? 1 });
  }
  async function startWorkflow(params: Record<string, unknown> = {}, actingUserId = USER, url = LIST): Promise<string> {
    const exec = await coord.start({ runtimeSessionId: 'rs-await', threadId: 'thread-await', companyId: ORG });
    await queue.enqueue({
      executionId: exec.executionId, companyId: ORG, kind: 'execution_start',
      payload: {
        schemaVersion: 1, workflowType: 'browser_extraction', executionId: exec.executionId, companyId: ORG, threadId: 'thread-await',
        workflowParams: { subType: 'browser_extraction', provider: 'linkedin_sales_navigator', url, actingUserId, ...params },
      },
    });
    return exec.executionId;
  }
  const status = async (id: string) => (await store.getExecution(id))!;
  const runOf = (executionId: string) => ct.runs().find((r) => r.workflow_execution_id === executionId)!;
  return { store, queue, coord, reconciler, recovery, runner, builders, pump, startWorkflow, status, runOf, consumed, submits, resumeDeps, listen, delivered };
}

