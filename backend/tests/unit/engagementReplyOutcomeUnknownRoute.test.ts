/**
 * G D4 C-9: the executor can answer status 'skipped' + reason 'OUTCOME_UNKNOWN' AFTER the provider call started (the
 * comment may already be posted). reply.ts mapped that to the generic 502 PLATFORM_EXECUTION_FAILED, which every client
 * shows as a red failure with the text kept - an invitation to resend. Now the route answers a DISTINCT code
 * (code 'OUTCOME_UNKNOWN', outcome_unknown: true; still non-2xx), and a real failure keeps PLATFORM_EXECUTION_FAILED.
 * Harness: copied from engagementAiSendBoundaryF5.test.ts (in-memory rows, executeAction mocked).
 */
// ── Controlled canonical state ───────────────────────────────────────────────
// The derivation itself is proven against a real in-memory database in the
// companion file. Here it is a controllable input so the race can be staged
// deterministically: what matters is that the send boundary ASKS, and obeys.
const actionableThreads = new Set<string>();
const isThreadActionableMock = jest.fn(
  async (_org: string, threadId: string) => actionableThreads.has(threadId),
);
const getThreadActionabilityMock = jest.fn(
  async (_org: string, ids: string[]) =>
    new Map(ids.map((id) => [id, actionableThreads.has(id)])),
);
jest.mock('../../services/engagementThreadService', () => ({
  isThreadActionable: (...a: [string, string]) => isThreadActionableMock(...a),
  getThreadActionability: (...a: [string, string[]]) => getThreadActionabilityMock(...a),
}));

// ── In-memory rows for the reply route ───────────────────────────────────────
interface Row { [k: string]: unknown }
const db: Record<string, Row[]> = {
  engagement_messages: [], engagement_threads: [], engagement_authors: [],
  ai_message_drafts: [], comment_replies: [],
};

function builder(table: string) {
  const filters: Array<[string, unknown]> = [];
  const rows = () => (db[table] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v));
  const api: any = {
    select() { return api; },
    eq(c: string, v: unknown) { filters.push([c, v]); return api; },
    in() { return api; },
    // G D8 C-19: the reply route's duplicate guard bounds its scan with .gte(created_at) (harness capability only)
    gte() { return api; },
    order() { return api; }, limit() { return api; },
    maybeSingle() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    single() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    update(patch: Row) {
      const upd: any = {
        eq(c: string, v: unknown) { filters.push([c, v]); return upd; },
        then(res: (v: unknown) => unknown) {
          for (const r of rows()) Object.assign(r, patch);
          return Promise.resolve({ error: null }).then(res);
        },
      };
      return upd;
    },
    upsert(row: Row) { (db[table] ??= []).push(row); return Promise.resolve({ error: null }); },
    insert(row: Row) {
      (db[table] ??= []).push(row);
      const ins: any = {
        select() { return ins; },
        single() { return Promise.resolve({ data: row, error: null }); },
        then(res: (v: unknown) => unknown) { return Promise.resolve({ error: null }).then(res); },
      };
      return ins;
    },
    then(res: (v: unknown) => unknown) { return Promise.resolve({ data: rows(), error: null }).then(res); },
  };
  return api;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => builder(t) } }));

// ── Route scaffolding ────────────────────────────────────────────────────────
const ORG = 'org_eng';
const USER = 'user_1';

jest.mock('@/lib/api/withContract', () => ({ withContract: (h: unknown) => h }));
jest.mock('../../../lib/api/withContract', () => ({ withContract: (h: unknown) => h }), { virtual: true });
jest.mock('../../services/userContextService', () => ({
  resolveUserContext: async () => ({ userId: USER, defaultCompanyId: ORG }),
  enforceCompanyAccess: async () => ({ userId: USER }),
}));
jest.mock('../../services/rbacService', () => ({
  enforceRole: async () => ({ userId: USER }),
}));
// The capability table is built from a Role enum that does not resolve under
// the unit-test module graph. Role membership is not what these tests are
// about — enforceRole is stubbed above — so the table is stubbed to match.
jest.mock('../../services/rbac/communityAiCapabilities', () => ({
  COMMUNITY_AI_CAPABILITIES: { EXECUTE_ACTIONS: ['SUPER_ADMIN'], VIEW_ACTIONS: ['SUPER_ADMIN'] },
}));

const executeActionMock = jest.fn(async () => ({
  ok: true, status: 'executed', platform_id: 'urn:li:comment:999', correlation_id: 'corr-1', response: {},
}));
jest.mock('../../services/communityAiActionExecutor', () => ({
  executeAction: (...a: unknown[]) => executeActionMock(...(a as [])),
}));
jest.mock('../../services/engagementCapabilityMap', () => ({
  resolveEngagementCapability: () => ({ status: 'api_verified', mode: 'api' }),
}));
jest.mock('../../services/responsePerformanceService', () => ({ recordReplyPerformance: async () => undefined }));
jest.mock('../../services/engagementOpportunityResolutionService', () => ({ resolveOpportunityByReply: async () => undefined }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: async () => undefined }));
jest.mock('../../services/aiSuggestionTrackingService', () => ({ recordSuggestionAccepted: async () => undefined }));
jest.mock('../../services/engagementThreadEventService', () => ({ recordThreadEvent: async () => undefined }));

import replyHandler from '../../../pages/api/engagement/reply';

function mockRes() {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  return res;
}

const THREAD = 't1';
const MESSAGE = 'm1';
const DRAFT = 'draft-1';

function seed() {
  db.engagement_messages = [{
    // ENG-004/G-04: explicit tenant, equal to the owning thread's.
    organization_id: ORG,
    id: MESSAGE, thread_id: THREAD, platform_message_id: 'urn:li:comment:1',
    post_comment_id: null, platform: 'linkedin', message_type: 'comment',
    author_id: null, raw_payload: {},
  }];
  db.engagement_threads = [{
    id: THREAD, organization_id: ORG, platform_thread_id: 'urn:li:share:1', raw_payload: {},
  }];
  db.ai_message_drafts = [{
    id: DRAFT, thread_id: THREAD, platform: 'linkedin', status: 'draft', generated_text: 'hi',
  }];
  db.comment_replies = [];
}

async function send(body: Record<string, unknown>) {
  const res = mockRes();
  await (replyHandler as any)({ method: 'POST', body, headers: {} }, res);
  return res;
}

const AI_SEND = {
  organization_id: ORG, thread_id: THREAD, message_id: MESSAGE,
  platform: 'linkedin', reply_text: 'Sounds good — Tuesday works.',
  ai_generated: true, ai_draft_id: DRAFT,
};

beforeEach(() => {
  seed();
  actionableThreads.clear();
  executeActionMock.mockClear();
  isThreadActionableMock.mockClear();
  getThreadActionabilityMock.mockClear();
});

describe('C-9: an unknown execution outcome is its own answer', () => {
  const MANUAL = { organization_id: ORG, thread_id: THREAD, message_id: MESSAGE, platform: 'linkedin', reply_text: 'Thanks!' };
  it('skipped / OUTCOME_UNKNOWN -> non-2xx with code OUTCOME_UNKNOWN and outcome_unknown: true (never PLATFORM_EXECUTION_FAILED)', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({
      ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN', error: { code: 'OUTCOME_UNKNOWN', cause: 'socket hang up' },
    }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatchObject({ code: 'OUTCOME_UNKNOWN', outcome_unknown: true });
    expect(res.body.code).not.toBe('PLATFORM_EXECUTION_FAILED');
  });
  it('CONTROL: a real failure keeps 502 PLATFORM_EXECUTION_FAILED (no outcome_unknown)', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({ ok: false, status: 'failed', error: 'PROVIDER_REJECTED' }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED' });
    expect(res.body.outcome_unknown).toBeUndefined();
  });
  it('CONTROL: executed -> 200', async () => {
    actionableThreads.add(THREAD);
    const res = await send(MANUAL);
    expect(res.statusCode).toBe(200);
  });
});

// G D6 C-14 (correct-sending BLOCKER): two executor shapes reached the generic 502 PLATFORM_EXECUTION_FAILED although
// the reply may be posted. PLATFORM_EXECUTION_FAILED is now ONLY for classifyResultCertainty === 'confirmed_not_sent'
// with no persist error.
describe('C-14: only a confirmed-not-sent result is PLATFORM_EXECUTION_FAILED', () => {
  const MANUAL = { organization_id: ORG, thread_id: THREAD, message_id: MESSAGE, platform: 'linkedin', reply_text: 'Thanks!' };
  it('PERSIST_FAILED after the run (execution may have happened) -> OUTCOME_UNKNOWN, never PLATFORM_EXECUTION_FAILED', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({
      ok: false, status: 'failed', error: 'PERSIST_FAILED', platform_id: 'urn:li:comment:(urn:li:activity:1,9)',
      response: { persist_error: 'PERSIST_FAILED', current_status: 'pending' },
    }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.body).toMatchObject({ code: 'OUTCOME_UNKNOWN', outcome_unknown: true });
  });
  it('sent_unverified (accepted by the platform, not confirmed) -> 200 { success, status: sent_unverified, confirmed: false }', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({
      ok: true, status: 'sent_unverified', platform_id: 'urn:li:comment:(urn:li:activity:1,7)', response: {},
    }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'sent_unverified', confirmed: false });
  });
  it('the dedup branch\'s sent_unverified (a prior run already posted) -> 200 sent_unverified, never a failure', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({
      ok: true, status: 'sent_unverified', deduplicated: true, prior_action_id: 'act-0', response: {},
    }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'sent_unverified', confirmed: false });
  });
  it('CONTROL: a confirmed-not-sent refusal (no persist error) is still 502 PLATFORM_EXECUTION_FAILED', async () => {
    actionableThreads.add(THREAD);
    executeActionMock.mockImplementationOnce(async () => ({ ok: false, status: 'failed', error: 'COMMENT_REJECTED' }) as any);
    const res = await send(MANUAL);
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED' });
  });
});
