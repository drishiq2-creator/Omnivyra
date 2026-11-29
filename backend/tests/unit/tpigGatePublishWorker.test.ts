/**
 * TPIG Phase B, WS-C - category 10, the PUBLISH worker. Drives the REAL processPublishJob through the real runJob
 * runner and the real backend/db/queries writers over the in-memory Postgres-shaped fake of
 * publishProcessorPostLevelIdempotency.test.ts (copied verbatim below), with the central gate running for real.
 *
 *   - mode unset            -> publishes exactly as today; the TPIG ledger/catalogue are never read;
 *   - enforce, no acceptance -> NO platform call; the job and the post are marked failed with the recorded
 *                              TPIG reason (nothing deleted, the account untouched); the delivery throws;
 *   - enforce, accepted      -> publishes (failing control).
 */
export {};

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

// ─── Platform boundary + peripheral collaborators ───────────────────────────

const platformCalls: string[] = [];
let platformOutcome: 'success' | 'failure' = 'success';

jest.mock('../../adapters/platformAdapter', () => ({
  publishToPlatform: jest.fn(async (scheduledPostId: string) => {
    platformCalls.push(scheduledPostId);
    // Latency is what opens the TOCTOU window a naive guard leaves open.
    await new Promise((r) => setTimeout(r, 15));
    if (platformOutcome === 'failure') {
      // A real adapter code for an explicit 429 rejection (linkedinAdapter): a
      // CONFIRMED "nothing was created" failure, which retries. (Was the
      // made-up 'RATE_LIMITED', which no adapter emits — an unknown code is now
      // an uncertain outcome; see backend/queue/publishOutcome.ts.)
      return { success: false, error: { code: 'LINKEDIN_RATE_LIMIT', message: 'slow down', retryable: true } };
    }
    return {
      success: true,
      platform_post_id: `plat_${scheduledPostId}_${platformCalls.length}`,
      post_url: `https://example.test/${scheduledPostId}`,
      published_at: new Date(),
    };
  }),
}));

const threadCalls: string[] = [];
jest.mock('../../services/threadRuntime/threadPublishOrchestrator', () => ({
  publishThread: jest.fn(async ({ root_scheduled_post_id }: any) => {
    threadCalls.push(root_scheduled_post_id);
    return { status: 'PUBLISHED', root_id: root_scheduled_post_id, total_nodes: 2, published_count: 2 };
  }),
}));

jest.mock('../../services/publishReadinessValidator', () => ({
  validatePublishReadiness: jest.fn(() => ({ ok: true, warnings: [] })),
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
  // The owning tenant resolves (social_accounts.company_id): the TPIG gate's organization input.
  resolvePublishingOrganization: jest.fn(async () => '11111111-1111-4111-8111-111111111111'),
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

// The tenant guard inside runJob is not under test here (covered by publishProcessorOrgUnreadable): admit the org.
jest.mock('../../security/TenantGuard', () => ({ assertTenantAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../services/tpig/integrationAgreementLedger', () => ({
  ...jest.requireActual('../../services/tpig/integrationAgreementLedger'),
  readTpigRows: jest.fn(),
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

import { UnrecoverableError, type Job } from 'bullmq';
import { ORG, approvedCatalogue, ledgerAccepting, setTpigMode } from '../helpers/tpigGateHarness';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ledger = require('../../services/tpig/integrationAgreementLedger');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const catalogue = require('../../services/tpig/agreementCatalogue');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const gov = require('../../services/tpig/governanceService');
import { processPublishJob } from '../../queue/jobProcessors/publishProcessor';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const USER = '00000000-0000-0000-0000-0000000000u1';
const ACCOUNT = '00000000-0000-0000-0000-0000000000a1';

function seedPost(id: string, overrides: Row = {}): Row {
  const row: Row = {
    id,
    user_id: USER,
    social_account_id: ACCOUNT,
    campaign_id: null,
    platform: 'linkedin',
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

function seedJob(id: string, scheduledPostId: string, overrides: Row = {}): Row {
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
    ...overrides,
  };
  store.queue_jobs.push(row);
  return row;
}

function job(id: string, scheduledPostId: string, attemptsMade = 0): Job<any> {
  return {
    id,
    data: { scheduled_post_id: scheduledPostId, social_account_id: ACCOUNT, user_id: USER },
    attemptsMade,
    opts: { attempts: 3 },
  } as unknown as Job<any>;
}

const post = (id: string) => store.scheduled_posts.find((r) => r.id === id)!;
const qjob = (id: string) => store.queue_jobs.find((r) => r.id === id)!;
const publishesFor = (id: string) => platformCalls.filter((p) => p === id).length;

beforeEach(() => {
  Object.keys(store).forEach((k) => { store[k] = []; });
  platformCalls.length = 0;
  threadCalls.length = 0;
  platformOutcome = 'success';
  writeLock = Promise.resolve();
});


// ─── TPIG ───────────────────────────────────────────────────────────────────
const CAT = approvedCatalogue();
let assertSpy: jest.SpyInstance;
afterAll(() => setTpigMode(undefined));
beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  setTpigMode(undefined);
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
});

describe('publishProcessor - TPIG use gate', () => {
  test('mode unset: publishes as today and the TPIG ledger/catalogue are never read', async () => {
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    await processPublishJob(job('qj-1', 'sp-1'));
    expect(publishesFor('sp-1')).toBe(1);
    expect(post('sp-1').status).toBe('published');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'social:linkedin' });
  });

  test('enforce, no acceptance: no platform call; job + post failed with the TPIG reason; nothing deleted', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    seedPost('sp-1', { platform: 'twitter' });
    seedJob('qj-1', 'sp-1');
    await expect(processPublishJob(job('qj-1', 'sp-1'))).rejects.toThrow('TPIG_AGREEMENT_REQUIRED');
    expect(platformCalls).toEqual([]);
    expect(post('sp-1').status).toBe('failed');
    expect(post('sp-1').error_code).toBe('TPIG_AGREEMENT_REQUIRED');
    expect(qjob('qj-1').status).toBe('failed');
    expect(qjob('qj-1').error_code).toBe('TPIG_AGREEMENT_REQUIRED');
    expect(String(qjob('qj-1').error_message)).toContain('TPIG_AGREEMENT_REQUIRED:social:x:required'); // twitter -> social:x
    expect(store.scheduled_posts).toHaveLength(1);
  });

  test('enforce, ledger unreadable: no platform call; recorded as TPIG_AGREEMENT_UNREADABLE', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue('unreadable');
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    await expect(processPublishJob(job('qj-1', 'sp-1'))).rejects.toThrow('TPIG_AGREEMENT_UNREADABLE');
    expect(platformCalls).toEqual([]);
    expect(qjob('qj-1').error_code).toBe('TPIG_AGREEMENT_UNREADABLE');
  });

  // E-2 (69eefa570 review): UNREADABLE is a transient read failure, so it must stay RETRYABLE; REQUIRED is terminal.
  test('enforce, no acceptance: the refusal is an UnrecoverableError (BullMQ stops; deterministic)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    const err = await processPublishJob(job('qj-1', 'sp-1')).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe('TPIG_AGREEMENT_REQUIRED');
  });

  test('enforce, ledger unreadable, NOT final: retryable plain Error; post keeps its status; no platform call', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue('unreadable');
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    const err = await processPublishJob(job('qj-1', 'sp-1', 0)).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe('TPIG_AGREEMENT_UNREADABLE');
    expect(platformCalls).toEqual([]);
    expect(post('sp-1').status).toBe('scheduled'); // the claim was given back: the retry can run
    expect(post('sp-1').error_code ?? null).not.toBe('TPIG_AGREEMENT_UNREADABLE');
    expect(qjob('qj-1')).toMatchObject({ status: 'failed', error_code: 'TPIG_AGREEMENT_UNREADABLE' });
  });

  test('enforce, ledger unreadable then readable: the BullMQ retry publishes exactly once', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValueOnce('unreadable');
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    const first = await processPublishJob(job('qj-1', 'sp-1', 0)).then(() => null, (e) => e);
    expect(first?.message).toBe('TPIG_AGREEMENT_UNREADABLE');
    // Calling the processor again bypasses BullMQ, so assert BullMQ WOULD redeliver: not an UnrecoverableError,
    // and the post was not marked failed in between.
    expect(first).not.toBeInstanceOf(UnrecoverableError);
    expect(post('sp-1').status).toBe('scheduled');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    await processPublishJob(job('qj-1', 'sp-1', 1));
    expect(publishesFor('sp-1')).toBe(1);
    expect(post('sp-1').status).toBe('published');
  });

  test('enforce, ledger unreadable on the FINAL attempt: post marked failed with TPIG_AGREEMENT_UNREADABLE', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue('unreadable');
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    await expect(processPublishJob(job('qj-1', 'sp-1', 2))).rejects.toThrow('TPIG_AGREEMENT_UNREADABLE');
    expect(platformCalls).toEqual([]);
    expect(post('sp-1')).toMatchObject({ status: 'failed', error_code: 'TPIG_AGREEMENT_UNREADABLE' });
  });

  test('enforce, accepted: publishes (failing control for the refusal above)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    seedPost('sp-1');
    seedJob('qj-1', 'sp-1');
    await processPublishJob(job('qj-1', 'sp-1'));
    expect(publishesFor('sp-1')).toBe(1);
    expect(post('sp-1').status).toBe('published');
  });
});

// ─── B-1(a): publishNow (manual publish route + cron safety net) ───────────
describe('publishNow - TPIG use gate (before the claim and any provider call)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { publishNow } = require('../../services/publishNowService');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const orgResolver = require('../../services/creator/publishingOrganizationResolver');
  const run = (id: string) => publishNow({ scheduled_post_id: id, social_account_id: ACCOUNT, user_id: USER, publish_source: 'test' });

  test('mode unset: publishes as today; the company is not even resolved by the gate; ledger never read', async () => {
    seedPost('sp-1');
    const r = await run('sp-1');
    expect(r.status).toBe('PUBLISHED');
    expect(publishesFor('sp-1')).toBe(1);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    expect(assertSpy).not.toHaveBeenCalled();
  });

  test('enforce, no acceptance: no claim, no provider call; post failed with the TPIG code; result suppressed', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    seedPost('sp-1');
    const r = await run('sp-1');
    expect(r).toMatchObject({ status: 'FAILED', suppressed: true, code: 'TPIG_AGREEMENT_REQUIRED' });
    expect(platformCalls).toEqual([]);
    expect(post('sp-1').status).toBe('failed');
    expect(post('sp-1').error_code).toBe('TPIG_AGREEMENT_REQUIRED');
    expect(String(post('sp-1').error_message)).toContain('TPIG_AGREEMENT_REQUIRED:social:linkedin:required');
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledWith({ socialAccountId: ACCOUNT });
    expect(store.scheduled_posts).toHaveLength(1);
  });

  test('enforce, no acceptance, thread root: the thread orchestrator is never called', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    seedPost('sp-t', { is_thread_start: true });
    const r = await run('sp-t');
    expect(r).toMatchObject({ status: 'FAILED', suppressed: true });
    expect(threadCalls).toEqual([]);
  });

  test('enforce, unresolvable company: fails closed (tenant_unresolved)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    orgResolver.resolvePublishingOrganization.mockResolvedValueOnce(null);
    seedPost('sp-1');
    const r = await run('sp-1');
    expect(r.message).toContain('tenant_unresolved');
    expect(platformCalls).toEqual([]);
  });

  test('enforce, accepted: publishes (failing control)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    seedPost('sp-1');
    const r = await run('sp-1');
    expect(r.status).toBe('PUBLISHED');
    expect(publishesFor('sp-1')).toBe(1);
  });
});

// ─── N-1: the publishNow refusal NEVER writes over an in-flight / cancelled / uncertain / failed row ───────────────
describe('publishNow refusal - write only from a plain scheduled row (N-1)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { publishNow } = require('../../services/publishNowService');
  const refuse = async (overrides: Row) => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    seedPost('sp-n1', overrides);
    const before = JSON.stringify(post('sp-n1'));
    const r = await publishNow({ scheduled_post_id: 'sp-n1', social_account_id: ACCOUNT, user_id: USER, publish_source: 'test' });
    expect(r).toMatchObject({ status: 'FAILED', suppressed: true, code: 'TPIG_AGREEMENT_REQUIRED' });
    expect(platformCalls).toEqual([]);
    return { before, after: JSON.stringify(post('sp-n1')) };
  };
  test.each([
    ['in flight (publishing + PUBLISH_CALL_STARTED)', { status: 'publishing', error_code: 'PUBLISH_CALL_STARTED' }],
    ['held pre-call claim (publishing + PUBLISH_CLAIMED:<token>)', { status: 'publishing', error_code: 'PUBLISH_CLAIMED:tok-1' }],
    ['cancelled fence (PRIOR_JOB_CANCEL_FAILED)', { status: 'cancelled', error_code: 'PRIOR_JOB_CANCEL_FAILED' }],
    ['uncertain failed (PUBLISH_OUTCOME_UNCERTAIN)', { status: 'failed', error_code: 'PUBLISH_OUTCOME_UNCERTAIN' }],
    ['plain retryable failed', { status: 'failed', error_code: 'LINKEDIN_RATE_LIMIT' }],
    ['scheduled but carrying a code', { status: 'scheduled', error_code: 'SOMETHING' }],
  ])('%s: left byte-identical', async (_name, overrides) => {
    const { before, after } = await refuse(overrides as Row);
    expect(after).toBe(before);
  });
  test('a plain scheduled row (no code) is marked failed with the TPIG code', async () => {
    const { before, after } = await refuse({ status: 'scheduled', error_code: null });
    expect(after).not.toBe(before);
    expect(post('sp-n1')).toMatchObject({ status: 'failed', error_code: 'TPIG_AGREEMENT_REQUIRED' });
  });
});
