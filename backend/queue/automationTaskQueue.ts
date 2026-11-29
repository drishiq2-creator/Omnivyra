/**
 * WS-6C Phase 2 — Dedicated BullMQ queue for Automation task dispatch.
 *
 * This module declares the queue and its job policy. Topology (corrected
 * 2026-11-29, Agent A; the manifest is the source of truth): the consumer is
 * registered by registerSharedConsumers (WS-6E, `consumedVia: 'shared'`), and the
 * producer is leadIntelligenceOrchestration/orchestrator.ts enqueueAutomationTask
 * (WS-6F), gated AUTOMATION_RUNTIME_ENABLED (default OFF). The Sales Navigator
 * worker dispatch does NOT use this queue (WORKER-DISPATCH.md).
 *
 * Automation summaries are built once, synchronously, by
 * `buildAutomationSummary` in leadIntelligenceOrchestration/orchestrator.ts.
 * When the enqueue path lands, jobs must carry that ALREADY-BUILT summary — the
 * consumer must never rebuild it, or the summary would be computed twice.
 *
 * Concurrency, attempts and backoff are bounded, mirroring the existing
 * semanticIndexingQueue policy. No autonomous job generation.
 */

import { Queue, type JobsOptions } from 'bullmq';
import { getRedisConfig, getQueuePrefix } from './bullmqClient';

export const AUTOMATION_TASK_QUEUE_NAME = 'automation-tasks' as const;

export const automationTaskDefaults: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 24 * 3600, count: 1000 },
  removeOnFail: { age: 14 * 24 * 3600 },
};

export const automationTaskQueue = new Queue(AUTOMATION_TASK_QUEUE_NAME, {
  connection: getRedisConfig(),
  prefix: getQueuePrefix(),
  defaultJobOptions: automationTaskDefaults,
});
