/**
 * G D8 C-18 (BLOCKING, correct-sending): "keep the text on outcome_unknown; the duplicate guard stops a resend" was false
 * for two real prior-row states G proved:
 *   (a) the PERSIST_FAILED leftover: community_ai_actions pending + api + no lease (+ approved_at) - classifyPersistedCertainty
 *       reads it confirmed_not_sent, so a second Send went out;
 *   (b) a silently 'executed' prior (lost 504 / dropped connection after the server finished) - identical text after an
 *       executed reply is allowed, so a second Send went out.
 * Fix under test: a CLIENT IDEMPOTENCY KEY. reply.ts uses 'engagement-reply:<key>' as the executor's idempotency key (the
 * (organization_id, idempotency_key) unique index of 20260522_community_ai_execution_integrity.sql) and, BEFORE
 * executeAction, replays a prior row with that key honestly: executed -> 200 sent; sent_unverified -> 200 sent_unverified;
 * a definite failure -> 502 PLATFORM_EXECUTION_FAILED; anything else (pending / approved / unknown / leased) -> 409
 * DUPLICATE_REPLY_PENDING_CONFIRMATION - never a second provider call. No key (old clients) -> a server key for that one
 * request (said so: idempotency_key_source 'server'); a malformed key -> 400 INVALID_IDEMPOTENCY_KEY (pre-send).
 * G D8 C-19: the duplicate guard's scan is bounded by created_at in the QUERY (201 old rows no longer block forever).
 * G D8 C-20: the 409 wording says what is unconfirmed and how to get out.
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
const KEY = 'k-TESTONLY-c18-route';
const IDEM = `engagement-reply:${KEY}`;
const POST = (over: Record<string, unknown> = {}) => ({ organization_id: ORG, thread_id: THREAD, message_id: MESSAGE, platform: 'linkedin', reply_text: TEXT, idempotency_key: KEY, ...over });
const row = (over: Record<string, unknown>) => ({
  id: 'prior-1', organization_id: ORG, platform: 'linkedin', action_type: 'reply', target_id: 'urn:li:share:1',
  idempotency_key: IDEM, status: 'pending', skip_reason: null, execution_mode: 'api', dispatch_lease_id: null,
  dispatch_lease_expires_at: null, execution_result: null, approved_at: new Date().toISOString(), final_text: TEXT,
  suggested_text: TEXT, created_at: new Date().toISOString(), ...over,
});
beforeEach(() => {
  actionableThreads.add(THREAD);
  (executeActionMock as jest.Mock).mockImplementation(async () => ({ ok: true, status: 'executed', platform_id: 'urn:li:comment:(urn:li:activity:1,9)', response: {} }));
});

describe('C-18: the same client key never creates a second action', () => {
  it('(a) the PERSIST_FAILED leftover (pending, api, no lease, approved_at) -> 409 already posted, executeAction NOT called', async () => {
    db.community_ai_actions.push(row({}));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION', replayed: true, prior_action_id: 'prior-1' });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('(b) a silently EXECUTED prior with the same key -> 200 sent (replayed), executeAction NOT called', async () => {
    db.community_ai_actions.push(row({ status: 'executed' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'executed', replayed: true, prior_action_id: 'prior-1' });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('a sent_unverified prior with the same key -> 200 sent_unverified (replayed, confirmed:false), no call', async () => {
    db.community_ai_actions.push(row({ status: 'skipped', skip_reason: 'SENT_UNVERIFIED' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'sent_unverified', confirmed: false, replayed: true });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('a DEFINITE failure with the same key -> 502 PLATFORM_EXECUTION_FAILED (replayed), no call', async () => {
    db.community_ai_actions.push(row({ status: 'failed' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED', replayed: true });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('envelope key = ledger key: the executor gets idempotency_key engagement-reply:<client key>', async () => {
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    expect((executeActionMock.mock.calls[0] as unknown[])[2]).toMatchObject({ idempotency_key: IDEM });
  });
  it('CONTROL: a NEW key with a different text -> allowed (executeAction called)', async () => {
    db.community_ai_actions.push(row({ status: 'executed' }));
    const res = await send(POST({ idempotency_key: 'k-ffffffffffffffff', reply_text: 'A different follow-up.' }));
    expect(res.statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
  it('CONTROL (existing behaviour): the SAME text with a NEW key after a confirmed executed reply -> allowed', async () => {
    db.community_ai_actions.push(row({ status: 'executed' }));
    const res = await send(POST({ idempotency_key: 'k-eeeeeeeeeeeeeeee' }));
    expect(res.statusCode).toBe(200);
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
  it('an old client with NO key still works: a server key for this one request (said so), executeAction called', async () => {
    const res = await send(POST({ idempotency_key: undefined }));
    expect(res.statusCode).toBe(200);
    const opts = (executeActionMock.mock.calls[0] as unknown[])[2] as { idempotency_key: string };
    expect(opts.idempotency_key).toMatch(/^engagement-reply:/);
    expect(opts.idempotency_key).not.toBe(IDEM);
    expect(res.body).toMatchObject({ idempotency_key_source: 'server' });
  });
  it('a malformed key -> 400 INVALID_IDEMPOTENCY_KEY, nothing sent', async () => {
    const res = await send(POST({ idempotency_key: 'bad key with spaces' }));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('the key lookup cannot be read -> 503 PRIOR_SEND_STATE_UNREADABLE, nothing sent', async () => {
    readFails.add('community_ai_actions');
    const res = await send(POST());
    expect(res.statusCode).toBe(503);
    expect(executeActionMock).not.toHaveBeenCalled();
  });
});

describe('C-19: the duplicate guard scan is bounded by created_at in the query', () => {
  const old = (i: number) => row({ id: `old-${i}`, idempotency_key: `engagement-reply:old-${i}`, status: 'skipped', skip_reason: 'SENT_UNVERIFIED', created_at: new Date(Date.now() - 48 * 3600_000).toISOString(), final_text: `old ${i}` });
  it('201 rows OLDER than the window -> allowed (they are not scanned)', async () => {
    for (let i = 0; i < 201; i += 1) db.community_ai_actions.push(old(i));
    const res = await send(POST({ idempotency_key: 'k-1111111111111111' }));
    expect(res.statusCode).toBe(200);
  });
  it('CONTROL: 201 rows WITHIN the window -> 503 (over the cap, fail closed)', async () => {
    for (let i = 0; i < 201; i += 1) db.community_ai_actions.push({ ...old(i), created_at: new Date().toISOString() });
    const res = await send(POST({ idempotency_key: 'k-2222222222222222' }));
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: 'PRIOR_SEND_STATE_UNREADABLE' });
  });
});

describe('C-20: the 409 says what is unconfirmed and how to get out', () => {
  it('wording: an identical reply from the last 24 h is still unconfirmed; check; change the text or resolve the earlier attempt', async () => {
    db.community_ai_actions.push(row({ idempotency_key: 'engagement-reply:other-key-00000001', status: 'skipped', skip_reason: 'SENT_UNVERIFIED' }));
    const res = await send(POST({ idempotency_key: 'k-3333333333333333' }));
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/identical reply from the last 24 hours is still unconfirmed/i);
    expect(res.body.error).toMatch(/change the text or resolve the earlier attempt/i);
    expect(res.body.prior_action_id).toBe('prior-1');
  });
});

// ---- G D9 -------------------------------------------------------------------------------------------------------------
describe('C-21: the executor IDEMPOTENCY_KEY_IN_USE (a concurrent request holds the key) is a 409, never a 502', () => {
  it('skipped / IDEMPOTENCY_KEY_IN_USE -> 409 DUPLICATE_REPLY_PENDING_CONFIRMATION (the client must NOT renew its key)', async () => {
    (executeActionMock as jest.Mock).mockImplementationOnce(async () => ({ ok: false, status: 'skipped', reason: 'IDEMPOTENCY_KEY_IN_USE', error: 'IDEMPOTENCY_KEY_IN_USE' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION' });
  });
  it('CONTROL: a skipped definite refusal with another reason -> 502 PLATFORM_EXECUTION_FAILED', async () => {
    (executeActionMock as jest.Mock).mockImplementationOnce(async () => ({ ok: false, status: 'skipped', reason: 'PLATFORM_POLICY_BLOCKED', error: 'PLATFORM_POLICY_BLOCKED' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED' });
  });
});

describe('C-23: the replay stays honest and org-scoped', () => {
  it('I5b: a lease-reaper "failed" (claimed, unreported: uncertain) replays as 409, never the 502 definite failure', async () => {
    db.community_ai_actions.push(row({ status: 'failed', execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED' } }));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION', replayed: true });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('I7: ANOTHER organization row with the same key is never replayed (this org send proceeds)', async () => {
    db.community_ai_actions.push(row({ organization_id: 'org_other', status: 'executed' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(res.body.replayed).toBeUndefined();
    expect(executeActionMock).toHaveBeenCalledTimes(1);
  });
});

describe('F4: a replayed definite pre-send refusal answers as the ORIGINAL refusal, not "already posted"', () => {
  it.each(['CONTACT_SUPPRESSED', 'CONTACT_IDENTITY_UNRESOLVED'])('skipped %s -> 403 with that code (replayed)', async (reason) => {
    db.community_ai_actions.push(row({ status: 'skipped', skip_reason: reason }));
    const res = await send(POST());
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: reason, replayed: true });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('skipped PLATFORM_POLICY_BLOCKED -> 502 PLATFORM_EXECUTION_FAILED with the reason (as for failed), replayed', async () => {
    db.community_ai_actions.push(row({ status: 'skipped', skip_reason: 'PLATFORM_POLICY_BLOCKED' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ code: 'PLATFORM_EXECUTION_FAILED', reason: 'PLATFORM_POLICY_BLOCKED', replayed: true });
  });
  it('CONTROL: skipped OUTCOME_UNKNOWN (uncertain) stays 409 already posted', async () => {
    db.community_ai_actions.push(row({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' }));
    expect((await send(POST())).statusCode).toBe(409);
  });
});

// G D10 C-25: the key names ONE draft. A prior row with the same key but a DIFFERENT (normalised) text is another
// draft - never replay its state (above all 'executed' for text that was never posted).
describe('C-25: a key reused for a different text is refused, never replayed', () => {
  it('same key, prior EXECUTED with a different text -> 409 IDEMPOTENCY_KEY_REUSED, executeAction NOT called', async () => {
    db.community_ai_actions.push(row({ status: 'executed', final_text: 'Some other reply', suggested_text: 'Some other reply' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(res.body.status).toBeUndefined();
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('the prior text is read from final_text, falling back to suggested_text', async () => {
    db.community_ai_actions.push(row({ status: 'executed', final_text: null, suggested_text: 'Some other reply' }));
    expect((await send(POST())).body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });
  it('CONTROL: the same text (normalised: case / whitespace) -> the replay as before (200 executed, replayed)', async () => {
    db.community_ai_actions.push(row({ status: 'executed', final_text: '  thanks for SHARING this!  ' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'executed', replayed: true });
  });
});

// G D11 C-26: an OPERATOR EDIT (community-ai/actions/execute.ts executing the row with an edited final_text) must not turn
// the user's resend of the ORIGINAL draft into KEY_REUSED -> renew -> a second public reply (G's probe).
describe('C-26: the same draft matches final_text OR suggested_text; KEY_REUSED never invites a duplicate', () => {
  it('G probe: prior EXECUTED, operator-edited final_text, original suggested_text = the resend -> 200 replay, no call', async () => {
    db.community_ai_actions.push(row({ status: 'executed', final_text: 'Edited by the operator', suggested_text: TEXT }));
    const res = await send(POST());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'executed', replayed: true });
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('neither text matches, prior EXECUTED (posted) -> 409 IDEMPOTENCY_KEY_REUSED with prior_posted:true (already-posted semantics), no call', async () => {
    db.community_ai_actions.push(row({ status: 'executed', final_text: 'Edited', suggested_text: 'Other draft' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: true });
    expect(res.body.error).not.toMatch(/send again/i);
    expect(executeActionMock).not.toHaveBeenCalled();
  });
  it('neither matches, prior UNKNOWN (pending, may be in flight) -> KEY_REUSED with prior_posted:true', async () => {
    db.community_ai_actions.push(row({ status: 'pending', final_text: 'Edited', suggested_text: 'Other draft' }));
    expect((await send(POST())).body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: true });
  });
  it('CONTROL: neither matches, prior a DEFINITE failure (confirmed not sent) -> KEY_REUSED with prior_posted:false (a new key may send)', async () => {
    db.community_ai_actions.push(row({ status: 'failed', final_text: 'Edited', suggested_text: 'Other draft' }));
    const res = await send(POST());
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: false });
  });
});
