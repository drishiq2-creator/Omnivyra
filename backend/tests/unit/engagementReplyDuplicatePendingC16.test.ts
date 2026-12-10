/**
 * G D7 C-16 (correct-sending): after a sent_unverified reply, a second Send of the SAME text was not deduped (every POST
 * mints a new actionId; the outreach safeguard covers DMs only and is off by default; THREAD_NOT_ACTIONABLE covers AI
 * drafts only) - one more click posted a duplicate public comment. reply.ts now refuses (409
 * DUPLICATE_REPLY_PENDING_CONFIRMATION, executeAction NOT called) a reply whose normalised text equals a prior
 * community_ai_actions row to the same target from the same org, within 24 h, whose certainty is unconfirmed
 * (sent_unverified / outcome unknown / in flight - the shared classifyPersistedCertainty, the bulk prior-send guard's
 * reading) or that is still queued for the extension. A read failure refuses 503 PRIOR_SEND_STATE_UNREADABLE (fail closed,
 * pre-send). Controls: a different text; an older row; a confirmed (executed) prior reply - today's behaviour, reported.
 * G D7 C-17 / P11: the manual-simulation lane (response.simulated) answers PLATFORM_EXECUTION_FAILED with no mirror.
 * Harness: engagementAiSendBoundaryF5.test.ts (in-memory rows, executeAction mocked), builder extended with in/gte.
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
  ai_message_drafts: [], comment_replies: [], community_ai_actions: [],
};

function builder(table: string) {
  const preds: Array<(r: Row) => boolean> = [];
  const rows = () => (db[table] ?? []).filter((r) => preds.every((p) => p(r)));
  const api: any = {
    select() { return api; },
    eq(c: string, v: unknown) { preds.push((r) => r[c] === v); return api; },
    in(c: string, v: unknown[]) { preds.push((r) => v.includes(r[c])); return api; },
    gte(c: string, v: unknown) { preds.push((r) => String(r[c] ?? '') >= String(v)); return api; },
    order() { return api; }, limit() { return api; },
    maybeSingle() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    single() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    update(patch: Row) {
      const upd: any = {
        eq(c: string, v: unknown) { preds.push((r) => r[c] === v); return upd; },
        then(res: (v: unknown) => unknown) {
          for (const r of rows()) Object.assign(r, patch);
          return Promise.resolve({ error: null }).then(res);
        },
      };
      return upd;
    },
    upsert(row: Row) { (db[table] ??= []).push(row); upserts.push({ table, row }); return Promise.resolve({ error: null }); },
    insert(row: Row) {
      (db[table] ??= []).push(row);
      const ins: any = {
        select() { return ins; },
        single() { return Promise.resolve({ data: row, error: null }); },
        then(res: (v: unknown) => unknown) { return Promise.resolve({ error: null }).then(res); },
      };
      return ins;
    },
    then(res: (v: unknown) => unknown) {
      if (readFails.has(table)) return Promise.resolve({ data: null, error: { message: 'READ_DOWN' } }).then(res);
      return Promise.resolve({ data: rows(), error: null }).then(res);
    },
  };
  return api;
}
const upserts: Array<{ table: string; row: Row }> = [];
const readFails = new Set<string>();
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
  db.community_ai_actions = [];
  upserts.length = 0;
  readFails.clear();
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


const TEXT = 'Thanks for sharing this!';
const MANUAL = (text = TEXT) => ({ organization_id: ORG, thread_id: THREAD, message_id: MESSAGE, platform: 'linkedin', reply_text: text });
let lastTarget: string | null = null;
beforeEach(() => {
  actionableThreads.add(THREAD);
  (executeActionMock as jest.Mock).mockImplementation(async (action: any) => {
    lastTarget = action.target_id;
    return { ok: true, status: 'sent_unverified', platform_id: 'urn:li:comment:(urn:li:activity:1,7)', response: {} } as any;
  });
});
const priorRow = (over: Record<string, unknown>) => ({
  id: 'prior-1', organization_id: ORG, platform: 'linkedin', action_type: 'reply', target_id: lastTarget,
  status: 'skipped', skip_reason: 'SENT_UNVERIFIED', execution_mode: 'api', final_text: TEXT, suggested_text: TEXT,
  created_at: new Date().toISOString(), dispatch_lease_id: null, dispatch_lease_expires_at: null, execution_result: null, ...over,
});

describe('C-16: a second identical Send after an unconfirmed one is refused before anything is sent', () => {
  it('first Send -> 200 sent_unverified; the same text again (prior row SENT_UNVERIFIED) -> 409, executeAction NOT called again', async () => {
    expect((await send(MANUAL())).statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    db.community_ai_actions.push(priorRow({}));
    const res = await send(MANUAL());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION', prior_action_id: 'prior-1' });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
  it('the text is compared normalised (case, surrounding / repeated whitespace)', async () => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow({}));
    const res = await send(MANUAL('  thanks   for sharing THIS!  '));
    expect(res.statusCode).toBe(409);
  });
  it.each([
    ['outcome unknown (skipped/OUTCOME_UNKNOWN)', { status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' }],
    ['queued for the extension (pending + browser)', { status: 'pending', skip_reason: null, execution_mode: 'browser' }],
    ['in flight (a live lease)', { status: 'pending', skip_reason: null, dispatch_lease_id: 'L', dispatch_lease_expires_at: new Date(Date.now() + 60_000).toISOString() }],
  ])('a prior %s with the same text -> 409', async (_n, over) => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow(over));
    expect((await send(MANUAL())).statusCode).toBe(409);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
  it('CONTROL: a DIFFERENT text to the same message -> allowed (executeAction called)', async () => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow({}));
    expect((await send(MANUAL('A different follow-up.'))).statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(2);
  });
  it('CONTROL: an unconfirmed prior OLDER than the window -> allowed', async () => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow({ created_at: new Date(Date.now() - 25 * 3600_000).toISOString() }));
    expect((await send(MANUAL())).statusCode).toBe(200);
  });
  it('CONTROL: a prior from ANOTHER organization never blocks', async () => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow({ organization_id: 'org_other' }));
    expect((await send(MANUAL())).statusCode).toBe(200);
  });
  it('REPORTED (today\'s behaviour, unchanged): an identical text after a CONFIRMED executed prior reply is allowed', async () => {
    await send(MANUAL());
    db.community_ai_actions.push(priorRow({ status: 'executed', skip_reason: null }));
    expect((await send(MANUAL())).statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(2);
  });
  it('a failed read of the prior sends -> 503 PRIOR_SEND_STATE_UNREADABLE, nothing sent (fail closed, pre-send)', async () => {
    await send(MANUAL());
    readFails.add('community_ai_actions');
    const res = await send(MANUAL());
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: 'PRIOR_SEND_STATE_UNREADABLE' });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
});

describe('C-17 / P11: the manual-simulation lane is never "sent" from the reply route', () => {
  it('a simulated sent_unverified (response.simulated) -> 502 PLATFORM_EXECUTION_FAILED, no mirrored reply', async () => {
    executeActionMock.mockImplementationOnce(async () => ({ ok: true, status: 'sent_unverified', response: { simulated: true } }) as any);
    const res = await send(MANUAL());
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED' });
    expect(upserts.filter((u) => u.table === 'engagement_messages')).toHaveLength(0);
  });
  it('CONTROL: a real sent_unverified -> 200 and the reply IS mirrored', async () => {
    const res = await send(MANUAL());
    expect(res.statusCode).toBe(200);
    expect(upserts.filter((u) => u.table === 'engagement_messages')).toHaveLength(1);
  });
  it('reachability: the route always passes an explicit api / browser mode (never manual) - so this lane is defence in depth', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').resolve(__dirname, '../../../pages/api/engagement/reply.ts'), 'utf8');
    expect(src).toMatch(/execution_mode: capability\.mode \?\? \(isDm \? 'browser' : 'api'\)/);
  });
});
