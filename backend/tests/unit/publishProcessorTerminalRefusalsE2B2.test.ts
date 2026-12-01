/**
 * E2-B2 — deterministic publish refusals are TERMINAL: BullMQ must not retry them.
 *
 * Before this fix the Step 4b readiness gate (validatePublishReadiness) and a
 * confirmed not-created adapter refusal marked `retryable: false`
 * (MEDIA_WOULD_BE_STRIPPED, CAPABILITY_NOT_SUPPORTED, ...) both ended the
 * delivery with a PLAIN Error. processPublishJob rethrows it to BullMQ
 * (queue `publish`, attempts: 3), so the same refusal ran three times, and the
 * queue_jobs row was left 'awaiting_retry' after each non-final attempt.
 *
 * Now both throw bullmq's UnrecoverableError (BullMQ moves the job straight to
 * failed, no retry) and the row records retry_state 'exhausted'.
 *
 * Controls pin what must NOT change: a transient not-created failure still
 * throws a retryable Error with 'awaiting_retry'; an uncertain outcome
 * (ambiguous adapter result, or a throw after the platform call started) still
 * ends with PUBLISH_OUTCOME_UNCERTAIN and NO throw at all — never terminal
 * not-sent, never retried — even when the adapter said retryable:false.
 *
 * Drives the REAL processPublishJob -> runJob -> processPublishJobInner chain
 * and the real db/queries writers over the in-memory store copied from
 * publishProcessorPostLevelIdempotency.test.ts.
 */

// ─── In-memory Postgres-shaped store ────────────────────────────────────────

type Row = Record<string, any>;

const store: Record<string, Row[]> = {
  scheduled_posts: [],
  queue_jobs: [],
  queue_job_logs: [],
  campaigns: [],
  daily_content_plans: [],
  worker_dead_letter_queue: [],
  companies: [],
};

/** Serialises writes so an `await`-interleaved test still sees row-at-a-time
 *  semantics, the way Postgres would. */
let writeLock: Promise<unknown> = Promise.resolve();
function serialised<T>(fn: () => T): Promise<T> {
  const next = writeLock.then(fn, fn);
  writeLock = next.catch(() => undefined);
  return next;
}

function matches(row: Row, state: any): boolean {
  for (const [k, v] of Object.entries(state.eq)) {
    if (row[k] !== v) return false;
  }
  for (const [k, vals] of Object.entries(state.in)) {
    if (!(vals as any[]).includes(row[k])) return false;
  }
  for (const [k, v] of Object.entries(state.lt)) {
    if (row[k] == null || !(row[k] < (v as any))) return false;
  }
  for (const [k, v] of Object.entries(state.is)) {
    if ((row[k] ?? null) !== v) return false;
  }
  for (const [k, criteria] of Object.entries(state.contains)) {
    const col = row[k];
    if (col == null || typeof col !== 'object') return false;
    if (!Object.entries(criteria as Row).every(([ck, cv]) => (col as Row)[ck] === cv)) return false;
  }
  return true;
}

/** Runs after a scheduled_posts update lands (what another execution does next, in a race). */
let afterPostWrite: ((patch: Row) => void) | null = null;

function buildChain(table: string) {
  const state: any = { eq: {}, in: {}, lt: {}, is: {}, contains: {}, update: null, insert: null, del: false };
  if (!store[table]) store[table] = [];

  const settle = (): Promise<{ data: any; error: null }> => serialised(() => {
    const rows = store[table];
    if (state.insert) {
      const incoming = Array.isArray(state.insert) ? state.insert : [state.insert];
      const created = incoming.map((r: Row) => ({
        id: r.id ?? `gen-${Math.random().toString(36).slice(2, 10)}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...r,
      }));
      rows.push(...created);
      return { data: created, error: null };
    }
    // Predicate is evaluated HERE, at write time, against current row state —
    // this is what makes the loser of a race match zero rows.
    const hit = rows.filter((r) => matches(r, state));
    if (state.del) {
      store[table] = rows.filter((r) => !hit.includes(r));
      return { data: hit, error: null };
    }
    if (state.update) {
      hit.forEach((r) => Object.assign(r, state.update));
      if (table === 'scheduled_posts' && hit.length > 0 && afterPostWrite) afterPostWrite(state.update);
    }
    return { data: hit, error: null };
  });

  const self: any = {
    select: (..._a: any[]) => self,
    insert: (rows: any) => { state.insert = rows; return self; },
    update: (data: any) => { state.update = data; return self; },
    delete: () => { state.del = true; return self; },
    eq: (f: string, v: any) => { state.eq[f] = v; return self; },
    in: (f: string, v: any[]) => { state.in[f] = v; return self; },
    lt: (f: string, v: any) => { state.lt[f] = v; return self; },
    lte: (f: string, v: any) => { state.lt[f] = v; return self; },
    is: (f: string, v: any) => { state.is[f] = v; return self; },
    contains: (f: string, v: any) => { state.contains[f] = v; return self; },
    order: () => self,
    limit: () => self,
    single: async () => {
      const { data } = await settle();
      const first = Array.isArray(data) ? data[0] : data;
      return first ? { data: first, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    },
    maybeSingle: async () => {
      const { data } = await settle();
      const first = Array.isArray(data) ? data[0] : data;
      return { data: first ?? null, error: null };
    },
    then: (onOk: any, onErr?: any) => settle().then(onOk, onErr),
  };
  return self;
}

jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => buildChain(table),
    rpc: async () => ({ data: null, error: { message: 'rpc missing' } }),
  },
}));

// ─── Platform boundary + readiness gate (controllable) ─────────────────────

const platformCalls: string[] = [];
let platformResult: any = null;
let platformThrows: Error | null = null;

jest.mock('../../adapters/platformAdapter', () => ({
  publishToPlatform: jest.fn(async (scheduledPostId: string) => {
    platformCalls.push(scheduledPostId);
    if (platformThrows) throw platformThrows;
    return platformResult;
  }),
}));

const threadCalls: string[] = [];
let readiness: any = { ok: true, warnings: [] };
jest.mock('../../services/publishReadinessValidator', () => ({
  validatePublishReadiness: jest.fn(() => readiness),
}));

jest.mock('../../services/threadRuntime/threadPublishOrchestrator', () => ({
  publishThread: jest.fn(async ({ root_scheduled_post_id }: any) => {
    threadCalls.push(root_scheduled_post_id);
    return { status: 'PUBLISHED', root_id: root_scheduled_post_id, total_nodes: 2, published_count: 2 };
  }),
}));

jest.mock('../../services/mediaReferenceResolver', () => ({
  refreshDurableMediaBeforePublish: jest.fn(async () => undefined),
}));
// The claim helpers now live in publishNowService and are SHARED with the
// worker, so this mock must expose the REAL ones — stubbing them would delete
// the boundary under test. Only the media-refresh side-effect is stubbed.
jest.mock('../../services/publishNowService', () => {
  const actual = jest.requireActual('../../services/publishNowService');
  return {
    ...actual,
    refreshScheduledPostMediaFromRefs: jest.fn(async () => undefined),
  };
});
jest.mock('../../services/creator/publishingOrganizationResolver', () => ({
  resolvePublishingOrganization: jest.fn(async () => null),
}));
// Stubbed for module-load reasons, not behavioural ones: the real module
// transitively imports the creator asset renderers, which import `config/` and
// hard-fail at import time without a populated .env.test. Nothing in the claim
// boundary touches it.
jest.mock('../../services/creator/creatorPublishResolution', () => ({
  resolvePublishMedia: jest.fn(async () => ({ mediaUrls: [], resolvedCount: 0 })),
}));
jest.mock('../../services/creatorQueueReliabilityService', () => ({
  recordPublishFailure: jest.fn(async () => undefined),
}));
jest.mock('../../services/errorRecoveryService', () => ({
  categorizeError: jest.fn((_platform: string, err: any) => ({
    code: err?.code ?? 'PROCESSING_ERROR',
    user_message: err?.message ?? String(err),
  })),
}));
jest.mock('../../services/analyticsService', () => ({ recordPostAnalytics: jest.fn(async () => undefined) }));
jest.mock('../../services/analyticsNormalizationService', () => ({ schedulePostPolls: jest.fn(async () => undefined) }));
jest.mock('../../services/activityLogger', () => ({ logActivity: jest.fn(async () => undefined) }));
jest.mock('../../services/userNotificationService', () => ({ createUserNotification: jest.fn(async () => undefined) }));
jest.mock('../../services/CampaignCompletionService', () => ({ checkAndCompleteCampaignIfEligible: jest.fn(async () => undefined) }));
jest.mock('../../security/audit/SecurityAuditService', () => ({ logSecurityEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/creator/strategyAttributionResolver', () => ({
  resolveStrategyAttributionForScheduledPost: jest.fn(async () => null),
}));
jest.mock('../../services/creator/variantExperimentLifecycle', () => ({
  notifyExperimentAssetPublished: jest.fn(() => undefined),
}));
// The execution governor is a per-tenant rate cap, not an idempotency
// mechanism. Grant every lease so the suite measures the boundary under test.
jest.mock('../../services/executionGovernor', () => ({
  acquire: jest.fn(() => ({ ok: true, release: () => undefined })),
}));

import { UnrecoverableError, type Job } from 'bullmq';
import { processPublishJob } from '../../queue/jobProcessors/publishProcessor';
import { createUserNotification } from '../../services/userNotificationService';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const USER = '00000000-0000-0000-0000-0000000000u1';
const ACCOUNT = '00000000-0000-0000-0000-0000000000a1';

function seedPost(id: string, overrides: Row = {}): Row {
  const row: Row = {
    id,
    user_id: USER,
    social_account_id: ACCOUNT,
    campaign_id: null,
    platform: 'reddit',
    content_type: 'post',
    content: 'body',
    media_urls: [],
    scheduled_for: new Date(Date.now() - 60_000).toISOString(),
    status: 'scheduled',
    platform_post_id: null,
    is_thread_start: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
  store.scheduled_posts.push(row);
  return row;
}

function seedJob(id: string, scheduledPostId: string): Row {
  const row: Row = {
    id,
    scheduled_post_id: scheduledPostId,
    job_type: 'publish',
    status: 'pending',
    attempts: 0,
    max_attempts: 3,
    scheduled_for: new Date(Date.now() - 60_000).toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  store.queue_jobs.push(row);
  return row;
}

/** First of three BullMQ attempts: a plain Error here WOULD be retried. */
function job(id: string, scheduledPostId: string): Job<any> {
  return {
    id,
    data: { scheduled_post_id: scheduledPostId, social_account_id: ACCOUNT, user_id: USER },
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as unknown as Job<any>;
}

const post = (id: string) => store.scheduled_posts.find((r) => r.id === id)!;
const qjob = (id: string) => store.queue_jobs.find((r) => r.id === id)!;

/** What BullMQ itself checks (job.js moveToFailed): instanceof OR name. */
const bullmqWillNotRetry = (e: unknown) =>
  e instanceof UnrecoverableError || (e as Error)?.name === 'UnrecoverableError';

async function runAndCatch(jobId: string, postId: string): Promise<unknown> {
  try {
    await processPublishJob(job(jobId, postId));
    return undefined;
  } catch (e) {
    return e;
  }
}

beforeEach(() => {
  Object.keys(store).forEach((k) => { store[k] = []; });
  platformCalls.length = 0;
  platformResult = { success: true, platform_post_id: 'plat-1', post_url: 'https://example.test/1', published_at: new Date() };
  platformThrows = null;
  readiness = { ok: true, warnings: [] };
  writeLock = Promise.resolve();
  (createUserNotification as jest.Mock).mockClear();
});

describe('E2-B2 — readiness refusal (Step 4b) is terminal', () => {
  test('throws UnrecoverableError so BullMQ does not retry; job + post failed with the reason; no platform call', async () => {
    readiness = { ok: false, code: 'PLATFORM_UNSUPPORTED', message: 'Reddit is not ready for publishing', warnings: [] };
    seedPost('sp-r');
    seedJob('qj-r', 'sp-r');

    const err = await runAndCatch('qj-r', 'sp-r');

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('PLATFORM_UNSUPPORTED');
    expect(bullmqWillNotRetry(err)).toBe(true);
    expect(platformCalls).toHaveLength(0);
    expect(qjob('qj-r')).toMatchObject({
      status: 'failed',
      error_code: 'PLATFORM_UNSUPPORTED',
      error_message: 'Reddit is not ready for publishing',
      retry_state: 'exhausted',
    });
    expect(post('sp-r')).toMatchObject({ status: 'failed', error_code: 'PLATFORM_UNSUPPORTED' });
  });

  test('a stalled re-delivery of the refused job does not run again (exhausted is honoured)', async () => {
    readiness = { ok: false, code: 'CAPABILITY_NOT_SUPPORTED', message: 'not supported', warnings: [] };
    seedPost('sp-r2');
    seedJob('qj-r2', 'sp-r2');
    await runAndCatch('qj-r2', 'sp-r2');
    readiness = { ok: true, warnings: [] };

    const again = await runAndCatch('qj-r2', 'sp-r2');
    expect(again).toBeUndefined();
    expect(platformCalls).toHaveLength(0);
  });
});

describe('E2-B2 — readiness refusal notifies the user exactly once', () => {
  test('attempt 1 readiness refusal creates ONE post_publish_failed notification, no "sent" claim', async () => {
    readiness = { ok: false, code: 'PLATFORM_UNSUPPORTED', message: 'Reddit is not ready for publishing', warnings: [] };
    seedPost('sp-n');
    seedJob('qj-n', 'sp-n');

    await runAndCatch('qj-n', 'sp-n');

    const calls = (createUserNotification as jest.Mock).mock.calls;
    expect(calls).toHaveLength(1);
    const n = calls[0][0];
    expect(n).toMatchObject({
      userId: USER,
      type: 'post_publish_failed',
      metadata: expect.objectContaining({ scheduled_post_id: 'sp-n', error_code: 'PLATFORM_UNSUPPORTED' }),
    });
    expect(n.message).toContain('Reddit is not ready for publishing');
    expect(`${n.title} ${n.message}`).not.toMatch(/\bsent\b/i);
  });

  test('a re-delivery after exhaustion does not notify again', async () => {
    readiness = { ok: false, code: 'PLATFORM_UNSUPPORTED', message: 'not ready', warnings: [] };
    seedPost('sp-n2');
    seedJob('qj-n2', 'sp-n2');
    await runAndCatch('qj-n2', 'sp-n2');
    expect(createUserNotification).toHaveBeenCalledTimes(1);
    expect(qjob('qj-n2').retry_state).toBe('exhausted');

    // Same job id delivered again (stalled re-delivery), refusal still in force.
    const again = await runAndCatch('qj-n2', 'sp-n2');
    expect(again).toBeUndefined(); // refused at Step 1, nothing re-run
    expect(createUserNotification).toHaveBeenCalledTimes(1);
  });
});

describe('E2-B2 — adapter retryable:false not-created refusal is terminal', () => {
  test('MEDIA_WOULD_BE_STRIPPED (retryable:false) throws UnrecoverableError; post failed; exhausted; user told on attempt 1', async () => {
    platformResult = {
      success: false,
      error: { code: 'MEDIA_WOULD_BE_STRIPPED', message: 'only one image is supported', retryable: false, delivery: 'not_sent' },
    };
    seedPost('sp-m', { platform: 'pinterest' });
    seedJob('qj-m', 'sp-m');

    const err = await runAndCatch('qj-m', 'sp-m');

    expect(bullmqWillNotRetry(err)).toBe(true);
    expect(platformCalls).toEqual(['sp-m']);
    expect(post('sp-m')).toMatchObject({ status: 'failed', error_code: 'MEDIA_WOULD_BE_STRIPPED' });
    expect(qjob('qj-m')).toMatchObject({ status: 'failed', retry_state: 'exhausted' });
    expect(createUserNotification).toHaveBeenCalledTimes(1);
  });

  test('CAPABILITY_NOT_SUPPORTED from the adapter compatibility gate (retryable:false, not_sent) is terminal', async () => {
    platformResult = {
      success: false,
      error: { code: 'CAPABILITY_NOT_SUPPORTED', message: 'unsupported', retryable: false, delivery: 'not_sent' },
    };
    seedPost('sp-c');
    seedJob('qj-c', 'sp-c');

    const err = await runAndCatch('qj-c', 'sp-c');

    expect(bullmqWillNotRetry(err)).toBe(true);
    expect(qjob('qj-c')).toMatchObject({ status: 'failed', retry_state: 'exhausted' });
    expect(post('sp-c')).toMatchObject({ status: 'failed', error_code: 'CAPABILITY_NOT_SUPPORTED' });
  });
});

describe('E2-B2 controls — unchanged behaviour', () => {
  test('control: a transient not-created failure (retryable:true) still throws a RETRYABLE Error, awaiting_retry', async () => {
    platformResult = { success: false, error: { code: 'LINKEDIN_RATE_LIMIT', message: 'slow down', retryable: true } };
    seedPost('sp-t', { platform: 'linkedin' });
    seedJob('qj-t', 'sp-t');

    const err = await runAndCatch('qj-t', 'sp-t');

    expect(err).toBeInstanceOf(Error);
    expect(bullmqWillNotRetry(err)).toBe(false);
    expect(qjob('qj-t')).toMatchObject({ status: 'failed', retry_state: 'awaiting_retry' });
    expect(post('sp-t').status).toBe('failed');
    // Not the final attempt, not terminal: no user notification yet (RULE 5 unchanged).
    expect(createUserNotification).not.toHaveBeenCalled();
  });

  test('control: an ambiguous adapter result is still PUBLISH_OUTCOME_UNCERTAIN with NO throw, even when retryable:false', async () => {
    // Unknown code, no delivery:'not_sent' -> classifyPublishAttempt 'ambiguous'.
    platformResult = { success: false, error: { code: 'API_ERROR', message: 'unclear', retryable: false } };
    seedPost('sp-u', { platform: 'pinterest' });
    seedJob('qj-u', 'sp-u');

    const err = await runAndCatch('qj-u', 'sp-u');

    expect(err).toBeUndefined(); // no BullMQ retry, and not a terminal "not sent" failure either
    expect(post('sp-u').error_code).toBe('PUBLISH_OUTCOME_UNCERTAIN');
    expect(qjob('qj-u').error_code).toBe('PUBLISH_OUTCOME_UNCERTAIN');
    expect(qjob('qj-u').retry_state).not.toBe('awaiting_retry');
    expect(platformCalls).toEqual(['sp-u']);
  });

  test('control: a throw after the platform call started is still uncertain with NO throw', async () => {
    platformThrows = new Error('socket hang up');
    seedPost('sp-x', { platform: 'linkedin' });
    seedJob('qj-x', 'sp-x');

    const err = await runAndCatch('qj-x', 'sp-x');

    expect(err).toBeUndefined();
    expect(post('sp-x').error_code).toBe('PUBLISH_OUTCOME_UNCERTAIN');
  });
});
