/**
 * Workstream D - the Community AI scheduler cron step (backend/scheduler/communityAiSchedulerCronJob.ts).
 *
 *  - OFF by default: only COMMUNITY_AI_SCHEDULER_CRON_ENABLED === 'true' enables it; OFF evaluates nothing.
 *  - ON: the REAL shouldRunCronJob (intent gate + usage + admin override + interval) still decides "due".
 *  - The trap: a new job key NOT in ALWAYS_RUN_JOBS is refused forever by the activity gate (control below);
 *    communityAiScheduler is listed, so switching it on really fires.
 * Redis is stubbed exactly as readinessSnapshotIntentGate.test.ts does (empty activity set).
 */
const zrange: { value: string[] | Error } = { value: [] };
jest.mock('../../queue/standaloneRedisClient', () => ({
  getInstrumentedStandaloneRedisClient: jest.fn(() => ({
    zrangebyscore: jest.fn(async () => { if (zrange.value instanceof Error) throw zrange.value; return zrange.value; }),
    zadd: jest.fn(async () => 1), zremrangebyscore: jest.fn(async () => 0), get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1), hincrby: jest.fn(async () => 1),
    hgetall: jest.fn(async () => ({})), expire: jest.fn(async () => 1), scan: jest.fn(async () => ['0', [] as string[]]),
    pipeline: jest.fn(() => ({ hincrby: jest.fn(), expire: jest.fn(), exec: jest.fn(async () => []) })),
  })),
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import {
  COMMUNITY_AI_SCHEDULER_INTERVAL_MS, COMMUNITY_AI_SCHEDULER_JOB_KEY, communityAiSchedulerCronEnabled,
  runCommunityAiSchedulerCronStep,
} from '../../scheduler/communityAiSchedulerCronJob';
import { ALWAYS_RUN_JOBS, getIntentGate, warmIntentContext } from '../../services/intentExecutionService';
import { shouldRunCronJob } from '../../services/adminRuntimeConfig';

const RESULT = { processed: 0, executed: 0, failed: 0, unknown: 0, not_started: 0 };
const NOW = 1_800_000_000_000;

describe('the env switch is strict and OFF by default', () => {
  it.each([undefined, '', 'false', 'TRUE', ' true', 'true ', '1', 'yes', 'on'])('%p -> OFF: nothing evaluated, nothing runs, lastRun unchanged', async (v) => {
    const env: Record<string, string | undefined> = v === undefined ? {} : { COMMUNITY_AI_SCHEDULER_CRON_ENABLED: v };
    const shouldRun = jest.fn(() => true);
    const run = jest.fn(async () => RESULT);
    expect(communityAiSchedulerCronEnabled(env)).toBe(false);
    expect(await runCommunityAiSchedulerCronStep(123, { env, shouldRun, run })).toEqual({ ran: false, reason: 'switch_off', lastRunMs: 123 });
    expect(shouldRun).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('an environment that throws on read is OFF', () => {
    const env = new Proxy({}, { get() { throw new Error('unreadable'); } }) as Record<string, string | undefined>;
    expect(communityAiSchedulerCronEnabled(env)).toBe(false);
  });

  it('the process default (no switch in this test process) is OFF', async () => {
    expect(process.env.COMMUNITY_AI_SCHEDULER_CRON_ENABLED).toBeUndefined();
    const run = jest.fn(async () => RESULT);
    expect((await runCommunityAiSchedulerCronStep(0, { shouldRun: () => true, run })).ran).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('control: exactly "true" -> ON, and the step runs the scheduler once and records lastRun', async () => {
    const env = { COMMUNITY_AI_SCHEDULER_CRON_ENABLED: 'true' };
    const shouldRun = jest.fn(() => true);
    const run = jest.fn(async () => RESULT);
    expect(await runCommunityAiSchedulerCronStep(0, { env, shouldRun, run, nowMs: () => NOW, log: () => undefined }))
      .toEqual({ ran: true, ok: true, lastRunMs: NOW, result: RESULT });
    expect(shouldRun).toHaveBeenCalledWith(COMMUNITY_AI_SCHEDULER_JOB_KEY, COMMUNITY_AI_SCHEDULER_INTERVAL_MS, 0);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('ON: the cron gate and the scheduler error path', () => {
  const env = { COMMUNITY_AI_SCHEDULER_CRON_ENABLED: 'true' };
  it('not due -> not run, lastRun unchanged', async () => {
    const run = jest.fn(async () => RESULT);
    expect(await runCommunityAiSchedulerCronStep(55, { env, shouldRun: () => false, run })).toEqual({ ran: false, reason: 'not_due', lastRunMs: 55 });
    expect(run).not.toHaveBeenCalled();
  });
  it('a scheduler throw is contained (the cron cycle continues); lastRun advances so it does not hot-loop', async () => {
    const out = await runCommunityAiSchedulerCronStep(0, { env, shouldRun: () => true, run: async () => { throw new Error('db down'); }, nowMs: () => NOW, log: () => undefined });
    expect(out).toEqual({ ran: true, ok: false, lastRunMs: NOW, error: 'db down' });
  });
});

describe('the ALWAYS_RUN_JOBS trap, through the REAL intent gate and REAL shouldRunCronJob', () => {
  beforeEach(async () => { zrange.value = []; await warmIntentContext(); });

  it('control: a job key NOT in ALWAYS_RUN_JOBS is refused forever with no recorded activity', () => {
    expect(ALWAYS_RUN_JOBS.has('aBrandNewCronJob')).toBe(false);
    expect(getIntentGate('aBrandNewCronJob')).toMatchObject({ allowed: false, reason: 'no_active_companies' });
    expect(shouldRunCronJob('aBrandNewCronJob', COMMUNITY_AI_SCHEDULER_INTERVAL_MS, 0)).toBe(false);
  });

  it('communityAiScheduler is listed, so the real gate lets it through (empty activity set and Redis error alike)', async () => {
    expect(ALWAYS_RUN_JOBS.has(COMMUNITY_AI_SCHEDULER_JOB_KEY)).toBe(true);
    expect(getIntentGate(COMMUNITY_AI_SCHEDULER_JOB_KEY)).toMatchObject({ allowed: true, reason: null });
    zrange.value = new Error('redis unavailable');
    await warmIntentContext();
    expect(getIntentGate(COMMUNITY_AI_SCHEDULER_JOB_KEY).allowed).toBe(true);
  });

  it('both ways with the REAL shouldRunCronJob: switch OFF -> not run; switch ON -> run; ON but just ran -> not due', async () => {
    const run = jest.fn(async () => RESULT);
    const off = await runCommunityAiSchedulerCronStep(0, { env: {}, shouldRun: shouldRunCronJob, run });
    expect(off.ran).toBe(false);
    expect(run).not.toHaveBeenCalled();

    const on = await runCommunityAiSchedulerCronStep(0, { env: { COMMUNITY_AI_SCHEDULER_CRON_ENABLED: 'true' }, shouldRun: shouldRunCronJob, run, log: () => undefined });
    expect(on.ran).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    const again = await runCommunityAiSchedulerCronStep(Date.now(), { env: { COMMUNITY_AI_SCHEDULER_CRON_ENABLED: 'true' }, shouldRun: shouldRunCronJob, run });
    expect(again).toMatchObject({ ran: false, reason: 'not_due' });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('cron.ts wiring (source pin; the cycle body is not unit-runnable)', () => {
  const cron = readFileSync(join(process.cwd(), 'backend/scheduler/cron.ts'), 'utf8');
  const body = cron.slice(cron.indexOf('async function runSchedulerCycleBody('));
  it('the cycle body calls the step with the REAL shouldRunCronJob and keeps lastRun from its answer', () => {
    expect(body.length).toBeGreaterThan(0);
    expect(body).toMatch(/lastCommunityAiSchedulerRun = \(await runCommunityAiSchedulerCronStep\(lastCommunityAiSchedulerRun, \{ shouldRun: shouldRunCronJob \}\)\)\.lastRunMs;/);
    expect(cron).toMatch(/^import \{ runCommunityAiSchedulerCronStep \} from '\.\/communityAiSchedulerCronJob';$/m);
  });
  it('cron.ts never calls runCommunityAiScheduler directly (the switch cannot be bypassed); control: the script does', () => {
    expect(cron).not.toMatch(/runCommunityAiScheduler\(/);
    expect(readFileSync(join(process.cwd(), 'scripts/communityAiScheduler.ts'), 'utf8')).toMatch(/runCommunityAiScheduler\(/);
  });
});
