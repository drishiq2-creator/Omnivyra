/**
 * PL-203 CLASS TEST - every cron job that must run unconditionally really passes the intent gate, and every
 * ALWAYS_RUN_JOBS member is a key some cron caller actually asks the gate about.
 *
 * The trap: shouldRunCronJob (adminRuntimeConfig.ts) consults getIntentGate (intentExecutionService.ts) first. Its
 * activity gate answers 'no_active_companies' unless the key is in ALWAYS_RUN_JOBS, and the activity set is never
 * written (recordUserActivity has no callers) - so a job not listed there NEVER fires. socialAccountTokenRefresh
 * (cron.ts) was not listed: the scheduled social token refresh never ran. connectorTokenRefresh WAS listed, but no
 * cron caller uses that key (a stale entry hiding the missing one).
 *
 * Gate keys are discovered from source, not hand-copied: every shouldRunCronJob("<key>", ...) in backend/scheduler/*.ts
 * and every deps.shouldRun(<CONST>, ...) whose CONST is a string literal in the same file.
 * Redis is stubbed exactly as readinessSnapshotIntentGate.test.ts does (empty activity set = no active company).
 */
const zrange: { value: string[] | Error } = { value: [] };
jest.mock('../../queue/standaloneRedisClient', () => ({
  getInstrumentedStandaloneRedisClient: jest.fn(() => ({
    zrangebyscore: jest.fn(async () => { if (zrange.value instanceof Error) throw zrange.value; return zrange.value; }),
    zadd: jest.fn(async () => 1), zremrangebyscore: jest.fn(async () => 0),
    // the all-companies config cache answers '[]' so the warm path never reaches the database
    get: jest.fn(async (key: string) => (key === 'omnivyra:intent:all_configs' ? '[]' : null)),
    set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1), hincrby: jest.fn(async () => 1),
    hgetall: jest.fn(async () => ({})), expire: jest.fn(async () => 1), scan: jest.fn(async () => ['0', [] as string[]]),
    pipeline: jest.fn(() => ({ hincrby: jest.fn(), expire: jest.fn(), exec: jest.fn(async () => []) })),
  })),
}));

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { ALWAYS_RUN_JOBS, getIntentGate, warmIntentContext } from '../../services/intentExecutionService';

const SCHEDULER_DIR = join(__dirname, '..', '..', 'scheduler');

/** Every key a scheduler file passes to the intent-gated shouldRunCronJob / deps.shouldRun. */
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

const schedulerFiles = readdirSync(SCHEDULER_DIR)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ name: f, src: readFileSync(join(SCHEDULER_DIR, f), 'utf8') }));
const GATE_KEYS = discoverGateKeys(schedulerFiles);

/**
 * Jobs that must run whether or not any company was recently active. Each is listed for a reason that is not
 * "optional work": token expiry, recovery, settlement, safety-net publishing, cleanup/compliance.
 */
const MUST_RUN_UNCONDITIONALLY = [
  'socialAccountTokenRefresh', // PL-203: an expired access token silently breaks every send/poll for that account
  'findDuePostsAndEnqueue',
  'conversationTriageWorker',
  'leadThreadQueueCleanup',
  'intelligenceEventCleanup',
  'engagementSignalArchive',
  'confidenceCalibration',
  'governanceAudit',
  'performanceAggregation',
  'staleExecutionSweep',
  'readinessSnapshot',
  'communityAiScheduler',
  'entitlementSettlementSweep',
  'csvMappingFirstAnswerPurge', // D-1: the 30-day read-time window is enforced on read, but storage hygiene (scope-only delete) must not wait on the never-written activity set
] as const;

/**
 * ALWAYS_RUN_JOBS members that are NOT a cron gate key today (no shouldRunCronJob caller asks for them), kept by
 * owner decision pending review - listed here so ANY OTHER unused member (a stale key like the removed
 * connectorTokenRefresh) fails the "used by a caller" assertion below.
 *   findDuePostsAndEnqueue    - cron.ts calls the publish safety net directly (ungated); also an intent-trigger key.
 *   conversationTriageWorker  - an executeWithRetry label in backend/workers/conversationTriageWorker.ts, not a gate key.
 */
const KNOWN_NON_GATE_MEMBERS = new Set(['findDuePostsAndEnqueue', 'conversationTriageWorker']);

describe('discovery reads the real scheduler sources (the scenario exists)', () => {
  it('finds the cron.ts gate keys, including socialAccountTokenRefresh, and the JOB_KEY-constant callers', () => {
    expect(GATE_KEYS.size).toBeGreaterThanOrEqual(40);
    expect(GATE_KEYS.get('socialAccountTokenRefresh')).toBe('cron.ts');
    expect(GATE_KEYS.get('communityAiScheduler')).toBe('communityAiSchedulerCronJob.ts');
    expect(GATE_KEYS.get('entitlementSettlementSweep')).toBe('entitlementSettlementCronJob.ts');
  });

  it('CONTROL: the parser handles both call shapes and ignores a constant it cannot resolve', () => {
    const k = discoverGateKeys([{ name: 'x.ts', src: `
      if (shouldRunCronJob("alpha", 1, 0)) {}
      if (shouldRunCronJob( 'beta' , 1, 0)) {}
      export const GAMMA_KEY = 'gamma' as const;
      deps.shouldRun(GAMMA_KEY, 1, 0);
      deps.shouldRun(UNRESOLVED_KEY, 1, 0);
    ` }]);
    expect([...k.keys()].sort()).toEqual(['alpha', 'beta', 'gamma']);
  });
});

describe('with NO active company, every must-run job passes the intent gate', () => {
  beforeAll(async () => { zrange.value = []; await warmIntentContext(); });

  it('CONTROL: an ordinary gated cron key is refused (no_active_companies) - the refusal scenario is real', () => {
    expect(GATE_KEYS.has('signalClustering')).toBe(true);
    expect(getIntentGate('signalClustering')).toMatchObject({ allowed: false, reason: 'no_active_companies' });
  });

  it.each(MUST_RUN_UNCONDITIONALLY.map((k) => [k]))('%s is allowed', (key) => {
    expect(getIntentGate(key)).toMatchObject({ allowed: true, reason: null });
  });

  it('when Redis ERRORS (indistinguishable from idle), socialAccountTokenRefresh is still allowed', async () => {
    zrange.value = new Error('redis unavailable');
    await warmIntentContext();
    expect(getIntentGate('socialAccountTokenRefresh').allowed).toBe(true);
    zrange.value = [];
    await warmIntentContext();
  });

  it('every must-run key is in ALWAYS_RUN_JOBS (the list and the set agree)', () => {
    const missing = MUST_RUN_UNCONDITIONALLY.filter((k) => !ALWAYS_RUN_JOBS.has(k));
    expect(missing).toEqual([]);
  });
});

describe('every ALWAYS_RUN_JOBS member is used by a caller (no stale keys)', () => {
  it('each member is a discovered gate key, or an explicitly documented non-gate member', () => {
    const stale = [...ALWAYS_RUN_JOBS].filter((k) => !GATE_KEYS.has(k) && !KNOWN_NON_GATE_MEMBERS.has(k));
    expect(stale).toEqual([]);
  });

  it('the documented non-gate members are still non-gate (if one becomes a gate key, drop it from the exception list)', () => {
    for (const k of KNOWN_NON_GATE_MEMBERS) expect(GATE_KEYS.has(k)).toBe(false);
  });

  it('every member is on the explicit must-run list (a new exemption needs a reason here)', () => {
    const unlisted = [...ALWAYS_RUN_JOBS].filter((k) => !(MUST_RUN_UNCONDITIONALLY as readonly string[]).includes(k));
    expect(unlisted).toEqual([]);
  });
});
