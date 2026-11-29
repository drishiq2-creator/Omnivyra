/**
 * WORKER-DISPATCH 2.5: the Sales Navigator Playwright worker's availability - PUBLISHED by the running consumer into
 * the EXISTING worker_health heartbeat table (20260679; writer queueOperationsService.recordWorkerHeartbeat) and READ
 * through the Control Tower's WorkerRuntimeAvailability port (salesNavEngineSelection.ts:60). D composes this reader
 * into its single availability read (register, B reconciliation #2); nothing here selects an engine.
 *
 * THE INVARIANT: "available" can only come from a running consumer. With the dispatch flag off or the consumer not
 * registered there is no fresh healthy row, so the read answers false and Playwright is never selected - a run is
 * never routed to an engine that nothing executes.
 *
 * Read answer (tri-state; a failed read is NEVER "no worker"):
 *   true          >= 1 row: worker_type 'salesnav_playwright', status 'healthy', heartbeat_at within 90 s,
 *                 metadata.draining false, metadata.capacity_free >= 1, metadata.schema 1
 *   false         no such row
 *   'unreadable'  the read errored / threw / returned a non-array
 */
import { ownedDbTable } from '../../db/writeOwner';
import { recordWorkerHeartbeat } from '../queueOperationsService';
import type { WorkerRuntimeAvailability } from '../automationControlPlane/salesNavEngineSelection';
// QA m-1: ONE clock-skew rule for every heartbeat - the same tolerance the extension heartbeat read applies
import { CLOCK_SKEW_TOLERANCE_SECONDS } from '../sessionAvailability/windows';

export const SALESNAV_WORKER_TYPE = 'salesnav_playwright' as const;
/** A heartbeat older than this is not a live worker (3 beats of SALESNAV_WORKER_HEARTBEAT_MS). */
export const SALESNAV_WORKER_FRESH_SECONDS = 90;
export const SALESNAV_WORKER_HEARTBEAT_MS = 30_000;
export const WORKER_AVAILABILITY_SCHEMA = 1;

/** What the running dispatcher knows about itself (no tenant data: counts only). */
export interface WorkerAvailabilitySnapshot {
  readonly dispatchEnabled: boolean;
  readonly draining: boolean;
  readonly chromiumReady: boolean;
  readonly readerReady: boolean;
  readonly capacityTotal: number;
  readonly capacityFree: number;
  readonly activeDrives: number;
}

/** healthy only when every precondition for taking a NEW run holds. */
export function workerHealthStatus(s: WorkerAvailabilitySnapshot): 'healthy' | 'degraded' {
  return s.dispatchEnabled && !s.draining && s.chromiumReady && s.readerReady && s.capacityTotal >= 1 ? 'healthy' : 'degraded';
}

export type HeartbeatWriter = typeof recordWorkerHeartbeat;

/** One heartbeat. ok:false when the write did not land (returned error or throw) - logged by the caller, never fatal. */
export async function publishWorkerAvailability(
  owner: string, s: WorkerAvailabilitySnapshot, deps: { write?: HeartbeatWriter; bootAt?: string } = {},
): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await (deps.write ?? recordWorkerHeartbeat)({
      workerId: owner,
      workerType: SALESNAV_WORKER_TYPE,
      queueName: null,
      status: workerHealthStatus(s),
      concurrency: Math.max(0, Math.trunc(s.capacityTotal)),
      metadata: {
        schema: WORKER_AVAILABILITY_SCHEMA,
        dispatch_enabled: s.dispatchEnabled,
        draining: s.draining,
        chromium_ready: s.chromiumReady,
        reader_ready: s.readerReady,
        capacity_total: s.capacityTotal,
        capacity_free: Math.max(0, s.capacityFree),
        active_drives: s.activeDrives,
        ...(deps.bootAt ? { boot_at: deps.bootAt } : {}),
      },
    });
    const err = (r as { error?: { message?: unknown } | null } | undefined)?.error;
    return err ? { ok: false, error: String(err.message ?? 'heartbeat_write_failed') } : { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).split(/\r?\n/)[0].slice(0, 200) };
  }
}

type Row = { status?: unknown; heartbeat_at?: unknown; metadata?: unknown };

/** PURE: is this worker_health row a live worker able to take one more run at `nowMs`? */
export function isAvailableWorkerRow(r: Row, nowMs: number): boolean {
  if (!r || r.status !== 'healthy') return false;
  const t = Date.parse(String(r.heartbeat_at ?? ''));
  if (!Number.isFinite(t) || nowMs - t > SALESNAV_WORKER_FRESH_SECONDS * 1000
      || t - nowMs > CLOCK_SKEW_TOLERANCE_SECONDS * 1000) return false;
  const m = r.metadata as Record<string, unknown> | null;
  if (!m || typeof m !== 'object') return false;
  return m.schema === WORKER_AVAILABILITY_SCHEMA && m.draining === false && m.dispatch_enabled === true
    && typeof m.capacity_free === 'number' && m.capacity_free >= 1;
}

/** THE reader for the WorkerRuntimeAvailability port. */
export function workerHealthRuntimeAvailability(
  deps: { table?: (name: string) => any; now?: () => Date } = {},
): WorkerRuntimeAvailability {
  return {
    async available() {
      try {
        const now = (deps.now ?? (() => new Date()))();
        const since = new Date(now.getTime() - SALESNAV_WORKER_FRESH_SECONDS * 1000).toISOString();
        const r = await (deps.table ?? ownedDbTable)('worker_health')
          .select('worker_id, status, heartbeat_at, metadata')
          .eq('worker_type', SALESNAV_WORKER_TYPE)
          .gte('heartbeat_at', since)
          .order('heartbeat_at', { ascending: false })
          .limit(20);
        if (!r || r.error || !Array.isArray(r.data)) return 'unreadable';
        return (r.data as Row[]).some((row) => isAvailableWorkerRow(row, now.getTime()));
      } catch {
        return 'unreadable';
      }
    },
  };
}
