/**
 * D-1 - the purge of expired CSV mapping first answers is a cron step that really fires.
 *
 * The trap (PL-203 / memory rule): shouldRunCronJob consults getIntentGate first, whose activity gate refuses every
 * key not in ALWAYS_RUN_JOBS (recordUserActivity has no callers). So the job's key is pinned three ways:
 *   1. it is DISCOVERED from the scheduler sources by the same parser as the PL-203 class test
 *      (cronAlwaysRunJobsClass.test.ts on fix/engagement-e1-batch-20261208, 6830af0c0, not on this branch yet):
 *      `deps.shouldRun(<CONST>, ...)` whose CONST is a string literal in the same file;
 *   2. cron.ts actually invokes the step with shouldRunCronJob;
 *   3. that key passes the REAL intent gate and the REAL shouldRunCronJob with no active company (control: an
 *      ordinary gated key is refused).
 */
const zrange: { value: string[] } = { value: [] };
jest.mock('../../queue/standaloneRedisClient', () => ({
  getInstrumentedStandaloneRedisClient: jest.fn(() => ({
    zrangebyscore: jest.fn(async () => zrange.value),
    zadd: jest.fn(async () => 1), zremrangebyscore: jest.fn(async () => 0),
    get: jest.fn(async (key: string) => (key === 'omnivyra:intent:all_configs' ? '[]' : null)),
    set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1), hincrby: jest.fn(async () => 1),
    hgetall: jest.fn(async () => ({})), expire: jest.fn(async () => 1), scan: jest.fn(async () => ['0', [] as string[]]),
    pipeline: jest.fn(() => ({ hincrby: jest.fn(), expire: jest.fn(), exec: jest.fn(async () => []) })),
  })),
}));

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { ALWAYS_RUN_JOBS, getIntentGate, warmIntentContext } from '../../services/intentExecutionService';
import { shouldRunCronJob } from '../../services/adminRuntimeConfig';
import {
  CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY,
  CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS,
  runCsvMappingFirstAnswerPurgeCronStep,
} from '../../scheduler/csvMappingFirstAnswerPurgeCronJob';

const SCHEDULER_DIR = join(__dirname, '..', '..', 'scheduler');

/** The PL-203 class-test parser (same two call shapes). */
function discoverGateKeys(files: Array<{ name: string; src: string }>): Map<string, string> {
  const keys = new Map<string, string>();
  for (const { name, src } of files) {
    for (const m of src.matchAll(/shouldRunCronJob\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)) keys.set(m[1], name);
    for (const m of src.matchAll(/\bshouldRun\(\s*([A-Z][A-Z0-9_]*)\s*,/g)) {
      const decl = new RegExp(`\\b${m[1]}\\s*=\\s*["'\`]([A-Za-z0-9_]+)["'\`]`).exec(src);
      if (decl) keys.set(decl[1], name);
    }
  }
  return keys;
}
const schedulerFiles = readdirSync(SCHEDULER_DIR).filter((f) => f.endsWith('.ts'))
  .map((f) => ({ name: f, src: readFileSync(join(SCHEDULER_DIR, f), 'utf8') }));
const GATE_KEYS = discoverGateKeys(schedulerFiles);

describe('the job key is discovered from source and wired into cron.ts', () => {
  it('the key is the agreed literal', () => {
    expect(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY).toBe('csvMappingFirstAnswerPurge');
  });

  it('discovery finds it in its own scheduler file (CONTROL: a known PL-203 key is discovered too, an unknown one is not)', () => {
    expect(GATE_KEYS.get('entitlementSettlementSweep')).toBe('entitlementSettlementCronJob.ts');
    expect(GATE_KEYS.has('aBrandNewCronJob')).toBe(false);
    expect(GATE_KEYS.get(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY)).toBe('csvMappingFirstAnswerPurgeCronJob.ts');
  });

  it('cron.ts runs the step with the intent-gated shouldRunCronJob', () => {
    const cron = readFileSync(join(SCHEDULER_DIR, 'cron.ts'), 'utf8');
    expect(cron).toMatch(/runCsvMappingFirstAnswerPurgeCronStep\(\s*lastCsvMappingFirstAnswerPurgeRun\s*,\s*\{\s*shouldRun:\s*shouldRunCronJob\s*\}\s*\)/);
    expect(cron).toMatch(/import \{ runCsvMappingFirstAnswerPurgeCronStep \} from '\.\/csvMappingFirstAnswerPurgeCronJob';/);
  });
});

describe('with NO active company, the purge passes the intent gate', () => {
  beforeAll(async () => { zrange.value = []; await warmIntentContext(); });

  it('CONTROL: an ordinary gated cron key is refused (no_active_companies) - the refusal scenario is real', () => {
    expect(GATE_KEYS.has('signalClustering')).toBe(true);
    expect(getIntentGate('signalClustering')).toMatchObject({ allowed: false, reason: 'no_active_companies' });
  });

  it('the purge key is in ALWAYS_RUN_JOBS and the gate admits it', () => {
    expect(ALWAYS_RUN_JOBS.has(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY)).toBe(true);
    expect(getIntentGate(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY)).toMatchObject({ allowed: true, reason: null });
  });

  it('the REAL shouldRunCronJob: due when never run, not due just after a run (daily interval)', () => {
    expect(CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(shouldRunCronJob(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY, CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS, 0)).toBe(true);
    expect(shouldRunCronJob(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY, CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS, Date.now())).toBe(false);
  });
});

describe('the step', () => {
  it('not due -> does not run the purge', async () => {
    const run = jest.fn();
    const out = await runCsvMappingFirstAnswerPurgeCronStep(5, { shouldRun: () => false, run });
    expect(out).toEqual({ ran: false, reason: 'not_due', lastRunMs: 5 });
    expect(run).not.toHaveBeenCalled();
  });

  it('due -> runs the purge once with its key and interval, and records the run', async () => {
    const shouldRun = jest.fn(() => true);
    const run = jest.fn(async () => ({ ok: true, deleted: 3, cutoff: 'c' }));
    const out = await runCsvMappingFirstAnswerPurgeCronStep(0, { shouldRun, run, nowMs: () => 777, log: () => undefined });
    expect(shouldRun).toHaveBeenCalledWith(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY, CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS, 0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ ran: true, ok: true, lastRunMs: 777 });
  });

  it('never throws: a purge that throws is reported', async () => {
    const out = await runCsvMappingFirstAnswerPurgeCronStep(0, {
      shouldRun: () => true, run: async () => { throw new Error('db down'); }, nowMs: () => 9, log: () => undefined,
    });
    expect(out).toMatchObject({ ran: true, ok: false, error: 'db down', lastRunMs: 9 });
  });
});
