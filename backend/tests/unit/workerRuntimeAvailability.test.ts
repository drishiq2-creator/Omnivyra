/**
 * WORKER-DISPATCH 2.5 - worker availability: PUBLISHED by the running consumer into worker_health, READ through the
 * Control Tower's WorkerRuntimeAvailability port. "available" can only come from a fresh, healthy, non-draining row
 * with free capacity; a failed read is 'unreadable', never "no worker". Plus A-Q6: recordWorkerHeartbeat returns the
 * upsert's error instead of dropping it.
 */
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: jest.fn() }));
import { ownedDbTable } from '../../db/writeOwner';
import { recordWorkerHeartbeat } from '../../services/queueOperationsService';
import {
  isAvailableWorkerRow, publishWorkerAvailability, SALESNAV_WORKER_TYPE, workerHealthRuntimeAvailability, workerHealthStatus,
  type WorkerAvailabilitySnapshot,
} from '../../services/workerDispatch/workerRuntimeAvailability';
import { salesNavWorkerDispatchEnabled } from '../../services/workerDispatch/dispatchFlag';
import { sanitiseWorkerId, workerIdentity } from '../../services/workerDispatch/workerIdentity';
import { CLOCK_SKEW_TOLERANCE_SECONDS } from '../../services/sessionAvailability/windows';

const NOW = new Date('2026-11-29T12:00:00Z');
const ready: WorkerAvailabilitySnapshot = { dispatchEnabled: true, draining: false, chromiumReady: true, readerReady: true, capacityTotal: 1, capacityFree: 1, activeDrives: 0 };

/** A worker_health double that APPLIES eq / gte / limit (rows it must exclude are present). */
function healthTable(rows: Array<Record<string, unknown>>, fail = false) {
  return (name: string) => {
    expect(name).toBe('worker_health');
    const f: Array<(r: Record<string, unknown>) => boolean> = [];
    let n = Infinity;
    const b: any = {
      select: () => b,
      eq: (c: string, v: unknown) => { f.push((r) => r[c] === v); return b; },
      gte: (c: string, v: string) => { f.push((r) => String(r[c]) >= v); return b; },
      order: () => b,
      limit: (k: number) => { n = k; return b; },
      then: (res: (v: unknown) => void) => res(fail ? { data: null, error: { message: 'down' } } : { data: rows.filter((r) => f.every((x) => x(r))).slice(0, n), error: null }),
    };
    return b;
  };
}
const row = (over: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) => ({
  worker_id: 'wkr:w.boot01', worker_type: SALESNAV_WORKER_TYPE, status: 'healthy', heartbeat_at: new Date(NOW.getTime() - 10_000).toISOString(),
  metadata: { schema: 1, dispatch_enabled: true, draining: false, capacity_free: 1, ...meta }, ...over,
});
const read = (rows: Array<Record<string, unknown>>, fail = false) => workerHealthRuntimeAvailability({ table: healthTable(rows, fail), now: () => NOW }).available();

describe('the reader (WorkerRuntimeAvailability port)', () => {
  it('a fresh healthy row with capacity -> true', async () => { expect(await read([row()])).toBe(true); });
  it.each([
    ['stale (older than 90 s)', row({ heartbeat_at: new Date(NOW.getTime() - 91_000).toISOString() })],
    ['degraded', row({ status: 'degraded' })],
    ['draining', row({}, { draining: true })],
    ['no free capacity', row({}, { capacity_free: 0 })],
    ['dispatch disabled', row({}, { dispatch_enabled: false })],
    ['another worker type', row({ worker_type: 'publishing' })],
    ['an unknown metadata schema', row({}, { schema: 2 })],
  ])('%s -> false (CONTROL: the healthy row in the same table -> true)', async (_l, bad) => {
    expect(await read([bad])).toBe(false);
    expect(await read([bad, row({ worker_id: 'wkr:ok.boot02' })])).toBe(true);
  });
  it('no rows -> false; a failed read -> unreadable (never "no worker"); a throwing table -> unreadable', async () => {
    expect(await read([])).toBe(false);
    expect(await read([row()], true)).toBe('unreadable');
    expect(await workerHealthRuntimeAvailability({ table: () => { throw new Error('x'); } }).available()).toBe('unreadable');
  });
  it('isAvailableWorkerRow refuses a heartbeat from the future beyond the shared skew tolerance (QA m-1: 5 s, as the extension)', () => {
    expect(isAvailableWorkerRow(row({ heartbeat_at: new Date(NOW.getTime() + 120_000).toISOString() }), NOW.getTime())).toBe(false);
    expect(isAvailableWorkerRow(row({ heartbeat_at: new Date(NOW.getTime() + (CLOCK_SKEW_TOLERANCE_SECONDS + 1) * 1000).toISOString() }), NOW.getTime())).toBe(false);
    expect(isAvailableWorkerRow(row({ heartbeat_at: new Date(NOW.getTime() + CLOCK_SKEW_TOLERANCE_SECONDS * 1000).toISOString() }), NOW.getTime())).toBe(true);
    expect(CLOCK_SKEW_TOLERANCE_SECONDS).toBe(5);
    expect(isAvailableWorkerRow(row(), NOW.getTime())).toBe(true);
  });
});

describe('the publisher', () => {
  it('healthy only when every precondition holds; each missing one is degraded', () => {
    expect(workerHealthStatus(ready)).toBe('healthy');
    for (const k of ['dispatchEnabled', 'chromiumReady', 'readerReady'] as const) expect(workerHealthStatus({ ...ready, [k]: false })).toBe('degraded');
    expect(workerHealthStatus({ ...ready, draining: true })).toBe('degraded');
    expect(workerHealthStatus({ ...ready, capacityTotal: 0 })).toBe('degraded');
  });
  it('writes the worker_health row the reader accepts (round trip), counts only - no tenant data', async () => {
    const written: any[] = [];
    const r = await publishWorkerAvailability('wkr:w.boot01', ready, { write: (async (x: any) => { written.push(x); return { error: null }; }) as never });
    expect(r).toEqual({ ok: true, error: null });
    expect(written[0]).toMatchObject({ workerId: 'wkr:w.boot01', workerType: SALESNAV_WORKER_TYPE, status: 'healthy', concurrency: 1 });
    expect(Object.keys(written[0].metadata).sort()).toEqual(['active_drives', 'capacity_free', 'capacity_total', 'chromium_ready', 'dispatch_enabled', 'draining', 'reader_ready', 'schema']);
    const asRow = { status: written[0].status, heartbeat_at: NOW.toISOString(), metadata: written[0].metadata };
    expect(isAvailableWorkerRow(asRow, NOW.getTime())).toBe(true);
  });
  it('a write that returns an error, or throws, is ok:false (CONTROL above: no error -> ok)', async () => {
    expect(await publishWorkerAvailability('o', ready, { write: (async () => ({ error: { message: 'rls' } })) as never })).toEqual({ ok: false, error: 'rls' });
    expect((await publishWorkerAvailability('o', ready, { write: (async () => { throw new Error('net'); }) as never })).ok).toBe(false);
  });
});

describe('A-Q6: recordWorkerHeartbeat returns the upsert error', () => {
  const upsertAnswer = (answer: unknown) => {
    (ownedDbTable as jest.Mock).mockReturnValue({ upsert: jest.fn(async () => answer) });
  };
  it('a failed upsert is RETURNED (it was dropped before)', async () => {
    upsertAnswer({ data: null, error: { message: 'permission denied', code: '42501' } });
    expect(await recordWorkerHeartbeat({ workerId: 'w', workerType: 't' })).toEqual({ error: { message: 'permission denied', code: '42501' } });
  });
  it('CONTROL: a successful upsert is { error: null }', async () => {
    upsertAnswer({ data: null, error: null });
    expect(await recordWorkerHeartbeat({ workerId: 'w', workerType: 't' })).toEqual({ error: null });
  });
});

describe('the flag and the worker identity', () => {
  it('SALESNAV_WORKER_DISPATCH_ENABLED is strict "true", default OFF', () => {
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'true' })).toBe(true);
    for (const v of [undefined, '', 'TRUE', '1', 'yes', ' true']) expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: v })).toBe(false);
  });
  it('identity: a valid wkr: owner per process; a fresh boot nonce is a different holder; garbage -> null', () => {
    const a = workerIdentity({ workerId: 'railway replica/7', bootNonce: 'bootnonce01' });
    expect(a?.owner).toBe('wkr:railway-replica-7.bootnonce01');
    expect(workerIdentity({ workerId: 'r7' })?.owner).not.toBe(workerIdentity({ workerId: 'r7' })?.owner);
    expect(workerIdentity({ workerId: '///' })).toBeNull();
    expect(workerIdentity({ workerId: 'ok', bootNonce: 'x' })).toBeNull();      // nonce too short for the owner shape
    expect(sanitiseWorkerId('a'.repeat(100))).toHaveLength(60);
  });
});
