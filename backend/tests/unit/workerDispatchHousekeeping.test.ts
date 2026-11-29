/**
 * WORKER-DISPATCH housekeeping, each with its control:
 *   1. rpaTaskQueue: a TERMINAL refusal is never re-run in-process (Agent E's accepted cross-owner edit).
 *   2. workerTopologyManifest: the automation-tasks entry names its REAL producer (the "NONE YET" note was stale), and
 *      the named producer exists in source.
 *   3. the worker never creates runs, selects / re-selects an engine, hands off, resumes or reconciles: a scan of EVERY
 *      module under backend/services/workerDispatch/ (keyed from the directory, not one file), with a planted control.
 *   4. backend/workers/main.ts registers the consumer ONLY on the browser worker with the strict flag, and records its
 *      stop + drain (virality-38 reconcile scope).
 */
import * as fs from 'fs';
import * as path from 'path';
import { enqueueRpaTask, startRpaWorker } from '../../services/rpaWorker/rpaTaskQueue';
import { QUEUE_TOPOLOGY } from '../../queue/workerTopologyManifest';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const task = { tenant_id: 't', organization_id: 'o', platform: 'linkedin', action_type: 'like' as const, target_url: 'https://www.linkedin.com/feed/', action_id: 'a1' };

describe('rpaTaskQueue: terminal refusals are not re-run', () => {
  it('a terminal failure runs ONCE; CONTROL: a plain definite failure (no durable claim) is re-run once', async () => {
    const terminal = jest.fn(async () => ({ success: false, error: 'RPA_SESSION_IDENTITY_MISMATCH', terminal: true }));
    startRpaWorker(terminal);
    expect(await enqueueRpaTask(task)).toMatchObject({ terminal: true });
    expect(terminal).toHaveBeenCalledTimes(1);
    const plain = jest.fn(async () => ({ success: false, error: 'RPA_SOMETHING' }));
    startRpaWorker(plain);
    await enqueueRpaTask(task);
    expect(plain).toHaveBeenCalledTimes(2);
  });
});

describe('workerTopologyManifest: automation-tasks', () => {
  const entry = QUEUE_TOPOLOGY.find((q) => q.queue === 'automation-tasks')!;
  it('the producer is named, not "NONE YET"', () => {
    expect(entry.enqueuedBy).not.toMatch(/NONE YET/);
    expect(entry.note ?? '').not.toMatch(/no producer yet/i);
    expect(entry.enqueuedBy).toMatch(/orchestrator\.ts enqueueAutomationTask/);
  });
  it('the named producer exists: orchestrator.ts enqueues automation-tasks through safeEnqueue behind AUTOMATION_RUNTIME_ENABLED', () => {
    const src = read('backend/services/leadIntelligenceOrchestration/orchestrator.ts');
    expect(src).toMatch(/async function enqueueAutomationTask\(/);
    expect(src).toMatch(/safeEnqueue\(\s*automationTaskQueue,/);
    expect(src).toMatch(/if \(!isAutomationRuntimeEnabled\(\)\) return null;/);
    // CONTROL: the same pattern does not match a file without the producer
    expect(read('backend/queue/automationTaskQueue.ts')).not.toMatch(/safeEnqueue\(\s*automationTaskQueue,/);
  });
});

/** Identifiers the worker must never call (create / select / move / resume / reconcile a run). */
const FORBIDDEN = [
  'startSalesNavRun', 'submitSalesNavExtraction', 'selectRunEngine', 'evaluateEngineEligibility', 'salesnav_run_select_engine',
  'handoffRunLease', 'salesnav_run_lease_handoff', 'reconcileRunPage', 'salesnav_run_lease_reconcile', 'resumeSalesNavRun',
];
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const hits = (src: string) => FORBIDDEN.filter((f) => new RegExp(`\\b${f}\\b`).test(stripComments(src)))
  .concat(/active_route\s*:|engine_selection_\w+\s*:/.test(stripComments(src)) ? ['writes active_route / engine_selection_*'] : []);

describe('the worker never creates runs or selects engines', () => {
  const dir = 'backend/services/workerDispatch';
  const files = fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.ts'));
  it('the module set exists (the scan is keyed from the directory)', () => {
    expect(files).toEqual(expect.arrayContaining(['salesNavDispatchLoop.ts', 'salesNavDispatchPorts.ts', 'salesNavDispatchWiring.ts', 'workerIdentity.ts', 'workerRuntimeAvailability.ts', 'dispatchFlag.ts']));
  });
  it.each(['salesNavDispatchLoop.ts', 'salesNavDispatchPorts.ts', 'salesNavDispatchWiring.ts', 'workerIdentity.ts', 'workerRuntimeAvailability.ts', 'dispatchFlag.ts'])('%s calls none of them', (f) => {
    expect(hits(read(`${dir}/${f}`))).toEqual([]);
  });
  it('every file in the directory is scanned (a new file is not exempt)', () => {
    for (const f of files) expect(hits(read(`${dir}/${f}`))).toEqual([]);
  });
  it('CONTROL: the scanner catches a planted call, a planted RPC name and a planted engine write', () => {
    expect(hits("await selectRunEngine(ctx, id, x);")).toEqual(['selectRunEngine']);
    expect(hits("rpc('salesnav_run_lease_handoff', {})")).toEqual(['salesnav_run_lease_handoff']);
    expect(hits("table('salesnav_extraction_runs').update({ active_route: 'rpa' })")).toEqual(['writes active_route / engine_selection_*']);
    expect(hits('// selectRunEngine is never called here')).toEqual([]);
  });
});

describe('backend/workers/main.ts registers the consumer (reconcile scope)', () => {
  const main = read('backend/workers/main.ts');
  it('only on the browser worker AND the strict flag; the module is loaded lazily', () => {
    expect(main).toMatch(/if \(isBrowserWorkerRuntime\(\) && salesNavWorkerDispatchEnabled\(\)\) \{/);
    expect(main).toMatch(/await import\('\.\.\/services\/workerDispatch\/salesNavDispatchWiring'\)/);
    expect(main).not.toMatch(/^import[^;]*salesNavDispatchWiring/m);
  });
  it('its stop is a runtime stop and its drain is a shutdown consumer', () => {
    expect(main).toMatch(/runtimeStops\.push\(\{ label: 'salesnav dispatch', stop: \(\) => dispatch\.stop\(\) \}\)/);
    expect(main).toMatch(/name: 'salesnav-dispatch', close: \(\) => \(salesNavDispatch as SalesNavDispatcher\)\.idle\(\)/);
  });
});
