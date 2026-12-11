/**
 * X closure (2026-12-08): mentions + DM ingestion into the unified engagement model,
 * DM replies only into an existing conversation, the X media switch, and the scopes.
 * Mocked provider and DB: this proves the code paths, NOT live X behaviour.
 */
type Row = Record<string, any>;
const mockAccounts: Row[] = [];
let mockCursor: Record<string, string | null> = {};
let mockCursorReadFails = false;
const mockCursorNots: string[] = [];
/** user_company_roles rows (active members) for companyOwnXIds. */
let mockMembers: Row[] = [];
let mockMembersFail = false;
/** Round 5 item 2: the members read answers the postgrest-js blank-404 shape (204, data null, error null). */
let mockMembers204 = false;
/** Round 6 NB-2 / NB-1: blank-404 (204) answers for the gate's sender / thread reads, and the consent scan pages. */
let mockSender204 = false;
let mockThread204 = false;
let mockConsentPageFail: null | 'error' | '204' = null;
const mockConsentQueries: Array<{ nots: string[] }> = [];
/** In-memory stand-in for the shared Redis DM-poll slot (SET NX PX). */
const mockRedisKeys = new Map<string, number>();
let mockRedisDown = false;
jest.mock('../../../lib/redis/canonicalClient', () => ({
  getStandaloneRedis: async () => {
    if (mockRedisDown) throw new Error('redis down');
    return { set: async (k: string, _v: string, _px: string, ttl: number, nx: string) => {
      if (nx !== 'NX' || mockRedisKeys.has(k)) return null;
      mockRedisKeys.set(k, ttl); return 'OK';
    } };
  },
}), { virtual: true });
const mockUpdates: Array<{ table: string; patch: Row; id?: unknown }> = [];
let mockThreadRow: Row | null = null;
/** Stored DM rows the send gate reads (thread th1). Filters are EVALUATED (eq + not is null + not in). */
let mockDmRows: Row[] = [];
let mockThreadReadFails = false;
let mockAccountRow: Row | null = null;

function chain(table: string) {
  const q: Row = { table, filters: {} as Row, ins: {} as Row, nots: [] as Array<[string, string, unknown]>, patch: null as Row | null, mode: 'select' };
  const b: any = {
    select: () => b,
    // Round 5: keyset paging is EVALUATED (order by key, > last key, limit) and answers carry status 200.
    order: (k: string) => { q.orderKey = k; return b; },
    limit: (n: number) => { q.limitN = n; return b; },
    gt: (k: string, v: unknown) => { q.gt = [k, v]; return b; },
    neq: (k: string, v: unknown) => { q.neqs = [...(q.neqs ?? []), [k, v]]; return b; },
    in: (k: string, v: unknown[]) => { q.ins[k] = v; return b; },
    range: (from: number, to: number) => { q.range = [from, to]; return b; },
    is: (k: string, v: unknown) => { q.filters[k] = v; return b; },
    not: (k: string, op: string, v: unknown) => { q.nots.push([k, op, v]); return b; },
    eq: (k: string, v: unknown) => { q.filters[k] = v; return b; },
    update: (p: Row) => { q.patch = p; q.mode = 'update'; return b; },
    maybeSingle: async () => {
      if (table === 'engagement_threads') return mockThreadReadFails ? { data: null, error: { message: 'x' }, status: 500 }
        : mockThread204 ? { data: null, error: null, status: 204 } : { data: mockThreadRow, error: null, status: 200 };
      if (table === 'social_accounts') {
        if (mockAccountRow) return { data: mockAccountRow, error: null, status: 200 }; // the webhook-trigger tests
        // Round 6 NB-2: the consent gate reads the SENDING account by id.
        if (mockSender204) return { data: null, error: null, status: 204 };
        // id AND company_id (tenant scoping in the query, round 6 short G item 1) are evaluated.
        const hit = mockAccounts.find((a) => a.id === q.filters.id && (!('company_id' in q.filters) || (a.company_id ?? null) === q.filters.company_id));
        return { data: hit ? { platform: 'x', ...hit } : null, error: null, status: 200 };
      }
      return { data: null, error: null, status: 200 };
    },
    then: (ok: any, ko: any) => {
      let r: any = { data: [], error: null };
      /** keyset + limit on a list answer (string keys). */
      const page = (rows: Row[]) => {
        let out = rows;
        if (q.orderKey) out = [...out].sort((a, b2) => String(a[q.orderKey]).localeCompare(String(b2[q.orderKey]), 'en', { numeric: true }));
        if (q.gt) out = out.filter((x) => String(x[q.gt[0]]).localeCompare(String(q.gt[1]), 'en', { numeric: true }) > 0);
        if (typeof q.limitN === 'number') out = out.slice(0, q.limitN);
        return out;
      };
      if (table === 'social_accounts') {
        // company_id (eq or is null) and user_id (in) are evaluated; other filters are not needed here.
        let rows = 'company_id' in q.filters ? mockAccounts.filter((a) => (a.company_id ?? null) === q.filters.company_id) : mockAccounts;
        if (q.ins.user_id) rows = rows.filter((a) => (q.ins.user_id as unknown[]).includes(a.user_id));
        r = { data: q.orderKey ? page(rows) : rows, error: null, status: 200 };
      }
      else if (table === 'user_company_roles') r = mockMembersFail ? { data: null, error: { message: 'read failed' }, status: 500 }
        : mockMembers204 ? { data: null, error: null, status: 204 }
          : { data: page(mockMembers.filter((m) => m.company_id === q.filters.company_id && (!q.filters.status || m.status === q.filters.status))), error: null, status: 200 };
      else if (table === 'engagement_messages' && q.mode === 'update') { mockUpdates.push({ table, patch: q.patch!, id: q.filters.id }); r = { data: null, error: null }; }
      else if (table === 'engagement_messages' && q.filters.thread_id) {
        const field = (row: Row, k: string) => (k.startsWith('raw_payload->>') ? row.raw_payload?.[k.slice('raw_payload->>'.length)] : row[k]);
        const rows = mockDmRows.filter((row) => Object.entries(q.filters).every(([k, v]) => field(row, k) === v)
          && (q.neqs ?? []).every(([k, v]: [string, unknown]) => field(row, k) !== v)
          && q.nots.every(([k, op, v]) => {
            const val = field(row, k);
            if (op === 'is' && v === null) return val !== null && val !== undefined;
            if (op === 'in') return !String(v).replace(/^\(|\)$/g, '').split(',').includes(String(val));
            throw new Error(`unmodelled filter ${op}`);
          }));
        mockConsentQueries.push({ nots: q.nots.map(([k, op]: [string, string]) => `${k} ${op}`) });
        r = mockConsentPageFail === 'error' ? { data: null, error: { message: 'read failed' }, status: 500 }
          : mockConsentPageFail === '204' ? { data: null, error: null, status: 204 }
            : { data: page(rows), error: null, status: 200 };
      }
      else if (table === 'engagement_messages') {
        if (mockCursorReadFails) r = { data: null, error: { message: 'read failed' } };
        else {
          mockCursorNots.push(...q.nots.map(([k, op, v]: [string, string, unknown]) => `${k} ${op} ${String(v)}`));
          const key = `${q.filters.message_type}|${q.filters['raw_payload->>x_account_id']}|${q.filters['raw_payload->>x_org_id']}`;
          r = { data: mockCursor[key] ? [{ platform_message_id: mockCursor[key] }] : [], error: null };
        }
      }
      return Promise.resolve(r).then(ok, ko);
    },
  };
  return b;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => chain(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => chain(t) }));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });
const mockGetToken = jest.fn(async (..._a: unknown[]): Promise<any> => ({ access_token: 'ACCESS-SECRET', refresh_token: 'r', expires_at: null, is_active: true }));
jest.mock('../../auth/tokenStore', () => ({ getToken: (...a: unknown[]) => mockGetToken(...a) }));
jest.mock('../../auth/tokenRefreshCore', () => ({ refreshTwitterTokenIfNeeded: jest.fn(async (a: any) => ({ status: 'still_valid', access_token: a.access_token })) }));
let mockTenantStatus: 'completed' | 'tenant_invalid' | 'pressure_rejected' = 'completed';
const mockRunJob = jest.fn(async (_spec: any, fn: () => Promise<unknown>) => (mockTenantStatus === 'completed' ? { status: 'completed', result: await fn() } : { status: mockTenantStatus, reason: 'x' }));
jest.mock('../../services/jobRunner', () => ({ runJob: (spec: any, fn: any) => mockRunJob(spec, fn) }));
const mockThreads: Row[] = [];
const mockMessages: Row[] = [];
jest.mock('../../services/engagementNormalizationService', () => ({
  resolveSource: jest.fn(async () => 'src-x'),
  resolveAuthor: jest.fn(async (a: Row) => `author-${a.platform_user_id}`),
  resolveThread: jest.fn(async (t: Row) => { mockThreads.push(t); return `thread-${t.organization_id}-${t.platform_thread_id}`; }),
  insertMessage: jest.fn(async (m: Row) => { mockMessages.push(m); return `msg-${m.platform_message_id}`; }),
}));

import {
  ingestXForTriggeredAccount,
  ingestXEngagement,
  __resetXIngestThrottle,
  xDmThreadKey,
} from '../../services/engagement/xEngagementIngestion';
import { executeAction, xDmConversationIdOf } from '../../services/platformConnectors/twitterConnector';
import { adapterCanPublishMedia } from '../../services/publishReadinessValidator';

const ALL = ['tweet.read', 'tweet.write', 'users.read', 'like.read', 'dm.read', 'dm.write', 'offline.access'];
const ACC_A = { id: 'sa-a', company_id: 'co-a', platform_user_id: '1001', granted_scopes: ALL };
const ACC_B = { id: 'sa-b', company_id: 'co-b', platform_user_id: '2002', granted_scopes: ALL };
const saved = { ...process.env };
let calls: string[] = [];

function xFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  return jest.fn(async (url: string) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? routes[key] : { status: 404, body: {} };
    const status = r.status ?? 200;
    return { ok: status < 300, status, json: async () => r.body, text: async () => JSON.stringify(r.body) } as any;
  });
}

beforeEach(() => {
  process.env = { ...saved };
  mockAccounts.splice(0, mockAccounts.length, ACC_A, ACC_B);
  mockCursor = {}; mockCursorReadFails = false; mockCursorNots.length = 0; mockMembers = []; mockMembersFail = false; mockMembers204 = false; mockConsentQueries.length = 0;
  mockSender204 = false; mockThread204 = false; mockConsentPageFail = null; mockAccountRow = null; mockRedisKeys.clear(); mockRedisDown = false;
  process.env.X_WEBHOOK_INGEST_ENABLED = 'true'; mockUpdates.length = 0; mockThreads.length = 0; mockMessages.length = 0;
  mockThreadRow = null; mockDmRows = []; mockThreadReadFails = false;
  mockTenantStatus = 'completed'; mockRunJob.mockClear();
  calls = [];
  __resetXIngestThrottle();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => { process.env = saved; });

const mentionsBody = (authorId: string, ids: string[]) => ({
  data: ids.map((id) => ({ id, text: `hello @brand ${id}`, author_id: authorId, conversation_id: `c${id}`, created_at: '2026-12-08T10:00:00Z', public_metrics: { like_count: 2, reply_count: 1 } })),
  includes: { users: [{ id: authorId, username: 'fan', name: 'Fan' }] },
});

describe('switches (every X read is billed)', () => {
  it('both off (default): no account read, no X call', async () => {
    const f = xFetch({});
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(f).not.toHaveBeenCalled();
    expect(s.accounts).toBe(0);
  });
});

describe('mentions', () => {
  beforeEach(() => { process.env.X_MENTIONS_INGEST_ENABLED = 'true'; });

  it('first run reads a bounded page; each account writes to ITS OWN company threads as message_type mention', async () => {
    const f = xFetch({ '/users/1001/mentions': { body: mentionsBody('777', ['11', '12']) }, '/users/2002/mentions': { body: mentionsBody('888', ['21']) } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(s.mentions).toBe(3);
    expect(calls.find((u) => u.includes('/users/1001/mentions'))).toContain('max_results=20');
    expect(calls.find((u) => u.includes('/users/1001/mentions'))).not.toContain('since_id');
    expect(mockMessages.every((m) => m.message_type === 'mention' && m.platform === 'x')).toBe(true);
    const a = mockMessages.filter((m) => m.raw_payload.x_account_id === '1001');
    expect(a.every((m) => m.thread_id.startsWith('thread-co-a-'))).toBe(true);
    const b = mockMessages.filter((m) => m.raw_payload.x_account_id === '2002');
    expect(b.every((m) => m.thread_id.startsWith('thread-co-b-'))).toBe(true);
  });

  it('later runs use since_id (only NEW mentions are read and billed)', async () => {
    mockCursor['mention|1001|co-a'] = '12';
    const f = xFetch({ '/mentions': { body: { data: [] } } });
    await ingestXEngagement({ fetchImpl: f as any });
    expect(calls.find((u) => u.includes('/users/1001/mentions'))).toContain('since_id=12');
  });

  it('a cursor read failure skips the account (never a full, billed re-read)', async () => {
    mockCursorReadFails = true;
    const f = xFetch({ '/mentions': { body: mentionsBody('777', ['11']) } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(f).not.toHaveBeenCalled();
    expect(s.skipped.error).toBe(2);
  });

  it('HTTP 402 (credits / spend cap) stops the whole run', async () => {
    const f = xFetch({ '/mentions': { status: 402, body: { title: 'CreditsDepleted' } } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(s.stopped).toBe('credits_exhausted');
    expect(calls).toHaveLength(1);
  });

  it('accounts needing reconnect are skipped, not called', async () => {
    mockGetToken.mockResolvedValueOnce({ access_token: 'x', is_active: false });
    const f = xFetch({ '/mentions': { body: { data: [] } } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(s.skipped.needs_reauth).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('CRITICAL: a soft-deleted / suspended company (tenant guard) is never read for or written to', async () => {
    mockTenantStatus = 'tenant_invalid';
    const f = xFetch({ '/mentions': { body: mentionsBody('777', ['11']) } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(f).not.toHaveBeenCalled();
    expect(mockMessages).toHaveLength(0);
    expect(s.skipped.tenant_tenant_invalid).toBe(2);
    expect(mockRunJob.mock.calls[0][0]).toMatchObject({ tenantId: 'co-a', concurrency: { key: 'tenant:co-a:queue:engagement-polling' } });
  });

  it('a scope the account never granted is never assumed (no call, honest skip)', async () => {
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, granted_scopes: ['tweet.write', 'offline.access'] });
    const f = xFetch({ '/mentions': { body: mentionsBody('777', ['11']) } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(f).not.toHaveBeenCalled();
    expect(s.skipped['scope_not_granted:mentions']).toBe(1);
  });

  it('no token value is logged', async () => {
    const spy = jest.spyOn(console, 'log');
    await ingestXEngagement({ fetchImpl: xFetch({ '/mentions': { body: { data: [] } } }) as any });
    expect(JSON.stringify(spy.mock.calls)).not.toContain('ACCESS-SECRET');
  });
});

describe('direct messages', () => {
  beforeEach(() => { process.env.X_DM_INGEST_ENABLED = 'true'; mockAccounts.splice(0, mockAccounts.length, ACC_A); });
  const dmBody = {
    data: [
      { id: '903', text: 'thanks!', sender_id: '1001', dm_conversation_id: '777-1001', created_at: '2026-12-08T10:03:00Z' },
      { id: '902', text: 'can you help?', sender_id: '777', dm_conversation_id: '777-1001', created_at: '2026-12-08T10:02:00Z' },
      { id: '901', text: 'older', sender_id: '777', dm_conversation_id: '777-1001', created_at: '2026-12-08T10:01:00Z' },
    ],
    includes: { users: [{ id: '777', username: 'fan' }, { id: '1001', username: 'brand' }] },
  };

  it('stores DMs as message_type dm in a dm: thread; our own messages are outgoing', async () => {
    const s = await ingestXEngagement({ fetchImpl: xFetch({ '/dm_events': { body: dmBody } }) as any });
    expect(s.dms).toBe(3);
    expect(mockThreads.every((t) => t.platform_thread_id === xDmThreadKey('777-1001') && t.organization_id === 'co-a')).toBe(true);
  });

  it('CRITICAL (G c B-1): direction and x_sender_id are written IN the insert; no second (fallible) direction write', async () => {
    await ingestXEngagement({ fetchImpl: xFetch({ '/dm_events': { body: dmBody } }) as any });
    expect(mockMessages.map((m) => [m.platform_message_id, m.direction, m.raw_payload.x_sender_id])).toEqual([
      ['903', 'outgoing', '1001'], ['902', 'incoming', '777'], ['901', 'incoming', '777'],
    ]);
    expect(mockUpdates).toEqual([]);
  });

  it('stops at the newest stored DM (no re-insert of known events)', async () => {
    mockCursor['dm|1001|co-a'] = '902';
    const s = await ingestXEngagement({ fetchImpl: xFetch({ '/dm_events': { body: dmBody } }) as any });
    expect(s.dms).toBe(1);
    expect(mockMessages.map((m) => m.platform_message_id)).toEqual(['903']);
  });

  it('an account connected before the DM scope (no dm.read) is skipped, honestly', async () => {
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, granted_scopes: ['tweet.read', 'users.read', 'offline.access'] });
    const f = xFetch({ '/dm_events': { body: dmBody } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(f).not.toHaveBeenCalled();
    expect(s.skipped['scope_not_granted:dm.read']).toBe(1);
  });

  it('DM polling is throttled (at most once per interval per process)', async () => {
    const f = xFetch({ '/dm_events': { body: { data: [] } } });
    await ingestXEngagement({ fetchImpl: f as any, now: () => 10_000_000 });
    await ingestXEngagement({ fetchImpl: f as any, now: () => 10_000_000 + 60_000 });
    expect(calls.filter((u) => u.includes('/dm_events'))).toHaveLength(1);
  });
});

describe('DM reply: only into an existing conversation the other person started', () => {
  const action = (over: Record<string, unknown> = {}) => ({ id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '777-1001', suggested_text: 'Happy to help', ...over }) as any;
  const OWNER = { socialAccountId: 'sa-a' };
  const dmRow = (sender: string | undefined, direction: string, xAccount = '1001') => ({ id: `m-${sender}-${direction}`, thread_id: 'th1', message_type: 'dm', direction, raw_payload: { kind: 'dm', x_account_id: xAccount, ...(sender === undefined ? {} : { x_sender_id: sender }) } });
  const COUNTERPART = dmRow('777', 'incoming');
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map([['content-type', 'application/json']]), json: async () => ({ data: { dm_conversation_id: '777-1001', dm_event_id: '9001' } }), text: async () => JSON.stringify({ data: { dm_conversation_id: '777-1001', dm_event_id: '9001' } }) }) as any);
  });
  afterEach(() => fetchSpy.mockRestore());

  it('conversation id resolution: a bare user id (would open a NEW conversation) is not accepted', () => {
    expect(xDmConversationIdOf(action())).toBe('777-1001');
    expect(xDmConversationIdOf(action({ target_id: '777' }))).toBeNull();
    expect(xDmConversationIdOf(action({ target_id: '777', metadata: { dm_thread_id: 'dm:777-1001' } }))).toBe('777-1001');
  });

  it('CRITICAL: no incoming DM from them → refused, nothing sent', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [];
    const r = await executeAction(action(), 'tok', OWNER);
    expect(r).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CRITICAL: an unknown conversation, or a bare user id, is refused; nothing sent', async () => {
    mockThreadRow = null;
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(await executeAction(action({ target_id: '777' }), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CRITICAL: a connection without dm.write is refused with "reconnect X", nothing sent', async () => {
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, granted_scopes: ['tweet.read', 'tweet.write', 'users.read'] });
    mockThreadRow = { id: 'th1' }; mockDmRows = [COUNTERPART];
    const r = await executeAction(action(), 'tok', OWNER);
    expect(r.success).toBe(false);
    expect(String(r.error)).toMatch(/^X_DM_SCOPE_NOT_GRANTED/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a failed conversation check is a pre-send refusal (never "open")', async () => {
    mockThreadReadFails = true;
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CONTROL: an open conversation (a counterpart DM) sends into THAT conversation and returns the DM event id', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [COUNTERPART];
    const r = await executeAction(action(), 'tok', OWNER);
    expect(r).toMatchObject({ success: true, platform_id: '9001' });
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://api.twitter.com/2/dm_conversations/777-1001/messages');
  });

  // ── G (c) B-1: consent is decided from the SENDER on the row, never from the direction column ──
  it('CRITICAL: our own DM left as direction incoming (a failed/lost flip) does NOT open the conversation; nothing sent', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [dmRow('1001', 'incoming')];
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL: a DM from ANOTHER of the company\'s own X accounts is not consent; nothing sent', async () => {
    mockAccounts.splice(0, mockAccounts.length, ACC_A, { ...ACC_A, id: 'sa-a2', platform_user_id: '1003', is_active: false });
    mockThreadRow = { id: 'th1' }; mockDmRows = [dmRow('1003', 'incoming')];
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL: an own-sent-only thread stays closed; nothing sent', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [dmRow('1001', 'outgoing'), dmRow('1001', 'outgoing')];
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL: a row stored before x_sender_id existed (no sender evidence) never opens; nothing sent', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [dmRow(undefined, 'incoming')];
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ── G (c) N-4: scope and consent belong to the account that OWNS the token ──
  it('CRITICAL: the token-owning account lacks dm.write while ANOTHER company account has it → refused; nothing sent', async () => {
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, granted_scopes: ['tweet.read', 'users.read'] }, { ...ACC_A, id: 'sa-a2', platform_user_id: '1003' });
    mockThreadRow = { id: 'th1' }; mockDmRows = [COUNTERPART];
    const r = await executeAction(action(), 'tok', OWNER);
    expect(String(r.error)).toMatch(/^X_DM_SCOPE_NOT_GRANTED/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL: a counterpart DM ingested for ANOTHER company account does not open it for this token; nothing sent', async () => {
    mockAccounts.splice(0, mockAccounts.length, ACC_A, { ...ACC_A, id: 'sa-a2', platform_user_id: '1003' });
    mockThreadRow = { id: 'th1' }; mockDmRows = [dmRow('777', 'incoming', '1003')];
    expect(await executeAction(action(), 'tok', OWNER)).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('an unknown token owner, or an account of another company, is refused pre-send', async () => {
    mockThreadRow = { id: 'th1' }; mockDmRows = [COUNTERPART];
    expect(await executeAction(action(), 'tok')).toMatchObject({ success: false, error: 'DM_TOKEN_ACCOUNT_UNKNOWN' });
    expect(await executeAction(action(), 'tok', { socialAccountId: 'sa-b' })).toMatchObject({ success: false, error: 'DM_TOKEN_ACCOUNT_NOT_ELIGIBLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('X media switch', () => {
  it('off by default (unchanged), on only when X_MEDIA_UPLOAD_ENABLED=true', () => {
    delete process.env.X_MEDIA_UPLOAD_ENABLED;
    expect(adapterCanPublishMedia('x')).toBe(false);
    process.env.X_MEDIA_UPLOAD_ENABLED = 'true';
    expect(adapterCanPublishMedia('x')).toBe(true);
    expect(adapterCanPublishMedia('twitter')).toBe(true);
  });
});

describe('webhook-triggered ingest (x-webhook-ingest)', () => {
  const dm = { data: [{ id: '902', text: 'hi', sender_id: '777', dm_conversation_id: '777-1001', created_at: '2026-12-08T10:02:00Z' }], includes: { users: [] } };
  beforeEach(() => { mockAccountRow = { ...ACC_A, platform: 'x', is_active: true }; });

  it('CONTROL: reads a small DM page for that account and writes to its company', async () => {
    const f = xFetch({ '/dm_events': { body: dm } });
    const r = await ingestXForTriggeredAccount('sa-a', ['dm'], f as any);
    expect(r.dms).toBe(1);
    expect(calls[0]).toContain('max_results=5');
  });

  it('CRITICAL: a soft-deleted / suspended company → no read, no write', async () => {
    mockTenantStatus = 'tenant_invalid';
    const f = xFetch({ '/dm_events': { body: dm } });
    const r = await ingestXForTriggeredAccount('sa-a', ['dm'], f as any);
    expect(r.skipped).toBe('tenant_tenant_invalid');
    expect(f).not.toHaveBeenCalled();
    expect(mockMessages).toHaveLength(0);
  });

  it('a busy tenant slot throws so BullMQ retries (a webhook trigger is never lost)', async () => {
    mockTenantStatus = 'pressure_rejected';
    await expect(ingestXForTriggeredAccount('sa-a', ['dm'], xFetch({}) as any)).rejects.toThrow(/busy/);
  });

  it('an account without dm.read is skipped (never assumed)', async () => {
    mockAccountRow = { ...ACC_A, platform: 'x', is_active: true, granted_scopes: ['tweet.read', 'users.read'] };
    const f = xFetch({ '/dm_events': { body: dm } });
    const r = await ingestXForTriggeredAccount('sa-a', ['dm'], f as any);
    expect(r.skipped).toBe('scope_not_granted');
    expect(f).not.toHaveBeenCalled();
  });

  it('an inactive or non-X account is not read', async () => {
    mockAccountRow = { ...ACC_A, platform: 'linkedin', is_active: true };
    const f = xFetch({});
    expect((await ingestXForTriggeredAccount('sa-a', ['dm'], f as any)).skipped).toBe('account_not_eligible');
    expect(f).not.toHaveBeenCalled();
  });
});

// ── TPIG USE gate (CT G pre-check 2026-12-09): reading a tenant's X mentions/DMs is a use of its integration ──
let mockTpigRefuse: string | null = null;
const mockTpigCalls: Array<Record<string, unknown>> = [];
jest.mock('../../services/tpig/integrationGate', () => ({
  ...jest.requireActual('../../services/tpig/integrationGate'),
  integrationUseDecision: jest.fn(async (req: Record<string, unknown>) => {
    mockTpigCalls.push(req);
    return mockTpigRefuse ? { use: false, code: 'TPIG_AGREEMENT_REQUIRED', reason: mockTpigRefuse } : { use: true };
  }),
}));

describe('TPIG: X ingestion is a gated use of the tenant integration', () => {
  beforeEach(() => { process.env.X_MENTIONS_INGEST_ENABLED = 'true'; mockTpigCalls.length = 0; mockGetToken.mockClear(); });
  afterEach(() => { mockTpigRefuse = null; });

  it('CRITICAL: a refused agreement skips the account: no token read, no X call, nothing written', async () => {
    mockTpigRefuse = 'TPIG_AGREEMENT_REQUIRED:social:x:missing';
    const f = xFetch({ '/mentions': { body: mentionsBody('777', ['11']) } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
    expect(mockMessages).toHaveLength(0);
    expect(s.skipped['TPIG_AGREEMENT_REQUIRED:social:x:missing']).toBe(s.accounts);
  });

  it('CONTROL: the gate is asked with the account OWN company and social:x; allowed -> ingestion runs', async () => {
    const f = xFetch({ '/users/1001/mentions': { body: mentionsBody('777', ['11']) }, '/users/2002/mentions': { body: { data: [] } } });
    const s = await ingestXEngagement({ fetchImpl: f as any });
    expect(mockTpigCalls.map((c) => c.organizationId).sort()).toEqual(['co-a', 'co-b']);
    expect(mockTpigCalls.every((c) => c.providerKey === 'social:x')).toBe(true);
    expect(s.mentions).toBe(1);
  });
});

// ── G pass (c) non-blocking (2026-12-09) ──
describe('G (c) N-1 / N-2: webhook-triggered ingest is switched and keyed per attempt', () => {
  const dm = { data: [{ id: '902', text: 'hi', sender_id: '777', dm_conversation_id: '777-1001', created_at: '2026-12-08T10:02:00Z' }], includes: { users: [] } };
  beforeEach(() => { mockAccountRow = { ...ACC_A, platform: 'x', is_active: true }; });

  it('CRITICAL (N-1, money): X_WEBHOOK_INGEST_ENABLED unset -> no account read, no X call', async () => {
    delete process.env.X_WEBHOOK_INGEST_ENABLED;
    const f = xFetch({ '/dm_events': { body: dm } });
    const r = await ingestXForTriggeredAccount('sa-a', ['dm'], f as any, { jobId: 'xwh-1', attempt: 1 });
    expect(r.skipped).toBe('webhook_ingest_disabled');
    expect(f).not.toHaveBeenCalled();
    expect(mockRunJob).not.toHaveBeenCalled();
  });
  it('N-1: only the strict value "true" switches it on', async () => {
    process.env.X_WEBHOOK_INGEST_ENABLED = 'yes';
    expect((await ingestXForTriggeredAccount('sa-a', ['dm'], xFetch({}) as any)).skipped).toBe('webhook_ingest_disabled');
  });
  it('CRITICAL (N-2): each BullMQ attempt has its OWN idempotency key (a retry is never skipped by the failed attempt\'s DLQ entry)', async () => {
    const f = xFetch({ '/dm_events': { body: dm } });
    await ingestXForTriggeredAccount('sa-a', ['dm'], f as any, { jobId: 'xwh-abc', attempt: 1 });
    await ingestXForTriggeredAccount('sa-a', ['dm'], f as any, { jobId: 'xwh-abc', attempt: 2 });
    const keys = mockRunJob.mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys).toEqual([
      'queue:x-engagement-ingest:co-a:sa-a:trigger:xwh-abc:a1',
      'queue:x-engagement-ingest:co-a:sa-a:trigger:xwh-abc:a2',
    ]);
    expect(mockRunJob.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2]);
  });
  it('N-2: the processor passes the job id and attempt (attemptsMade + 1)', async () => {
    const { processEngagementPollingQueueJob } = require('../../queue/jobProcessors/engagementWebhookIngestProcessor');
    const spy = jest.spyOn(require('../../services/engagement/xEngagementIngestion'), 'ingestXForTriggeredAccount').mockResolvedValue({ mentions: 0, dms: 0, skipped: null, stopped: null });
    await processEngagementPollingQueueJob({ id: 'xwh-9', name: 'x-webhook-ingest', attemptsMade: 2, data: { source: 'x-webhook', socialAccountId: '11111111-1111-4111-8111-111111111111', kinds: ['dm'] } });
    expect(spy).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', ['dm'], undefined, { jobId: 'xwh-9', attempt: 3 });
    spy.mockRestore();
  });
});

describe('G (c) N-1: only RECEIVED DMs trigger a read', () => {
  const { extractXWebhookTriggers } = require('../../services/xWebhook');
  it('X Activity API: dm.sent / chat.sent trigger nothing; dm.received does', () => {
    expect(extractXWebhookTriggers({ data: { event_type: 'dm.sent', filter: { user_id: '5' } } }).triggers).toEqual([]);
    expect(extractXWebhookTriggers({ data: { event_type: 'chat.sent', filter: { user_id: '5' } } }).triggers).toEqual([]);
    expect(extractXWebhookTriggers({ data: { event_type: 'dm.received', filter: { user_id: '5' } } }).triggers).toEqual([{ xUserId: '5', kind: 'dm' }]);
  });
  it('Account Activity: a batch of only our own sent DMs triggers nothing; one received DM triggers', () => {
    const own = { type: 'message_create', message_create: { sender_id: '5', target: { recipient_id: '9' } } };
    const theirs = { type: 'message_create', message_create: { sender_id: '9', target: { recipient_id: '5' } } };
    expect(extractXWebhookTriggers({ for_user_id: '5', direct_message_events: [own] }).triggers).toEqual([]);
    expect(extractXWebhookTriggers({ for_user_id: '5', direct_message_events: [own, theirs] }).triggers).toEqual([{ xUserId: '5', kind: 'dm' }]);
  });
});

describe('G (c) N-5: the since_id cursor never takes a row without a timestamp', () => {
  it('the cursor read excludes NULL platform_created_at (DESC puts NULLs first)', async () => {
    process.env.X_MENTIONS_INGEST_ENABLED = 'true';
    mockAccounts.splice(0, mockAccounts.length, ACC_A);
    await ingestXEngagement({ fetchImpl: xFetch({ '/mentions': { body: { data: [] } } }) as any });
    expect(mockCursorNots).toContain('platform_created_at is null');
  });
});

describe('G (c) N-10: one DM poll per interval across ALL processes', () => {
  beforeEach(() => { process.env.X_DM_INGEST_ENABLED = 'true'; mockAccounts.splice(0, mockAccounts.length, ACC_A); });
  it('CRITICAL: a second process (fresh in-process timestamp) does not poll while the shared slot is held', async () => {
    const f = xFetch({ '/dm_events': { body: { data: [] } } });
    await ingestXEngagement({ fetchImpl: f as any, now: () => 50_000_000 });
    __resetXIngestThrottle(); // another worker / a restart: its own timestamp is 0
    await ingestXEngagement({ fetchImpl: f as any, now: () => 50_000_000 + 1_000 });
    expect(calls.filter((u) => u.includes('/dm_events'))).toHaveLength(1);
    expect([...mockRedisKeys.entries()]).toEqual([['omnivyra:x-engagement:dm-poll-slot', 60 * 60 * 1000]]);
  });
  it('CRITICAL: Redis unavailable -> no DM poll (never an unthrottled billed read)', async () => {
    mockRedisDown = true;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = xFetch({ '/dm_events': { body: { data: [] } } });
    await ingestXEngagement({ fetchImpl: f as any, now: () => 70_000_000 });
    expect(calls.filter((u) => u.includes('/dm_events'))).toHaveLength(0);
  });
});

describe('G (c) round 2 NB-1 / NB-2: "us" is every own X account, including company-less accounts of members', () => {
  beforeEach(() => { process.env.X_DM_INGEST_ENABLED = 'true'; });

  it('CRITICAL (NB-1): a DM from ANOTHER own X account of the company is stored as outgoing', async () => {
    mockAccounts.splice(0, mockAccounts.length, ACC_A, { ...ACC_A, id: 'sa-a2', platform_user_id: '1003', is_active: false });
    const body = { data: [{ id: '950', text: 'internal', sender_id: '1003', dm_conversation_id: '1001-1003', created_at: '2026-12-08T11:00:00Z' }], includes: { users: [] } };
    await ingestXEngagement({ fetchImpl: xFetch({ '/dm_events': { body } }) as any, claimDmPollSlot: async () => true, now: () => 90_000_000 });
    // (the mock's account list ignores is_active, so each own account ingests it: every write must be outgoing)
    expect(mockMessages.length).toBeGreaterThan(0);
    expect(mockMessages.every((m) => m.platform_message_id === '950' && m.direction === 'outgoing')).toBe(true);
  });

  it('CRITICAL (NB-2): a DM sent by a COMPANY-LESS X account of a member is not consent; nothing sent', async () => {
    const fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map(), json: async () => ({}) }) as any);
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, { id: 'sa-legacy', company_id: null, user_id: 'u-1', platform: 'x', platform_user_id: '4004', granted_scopes: ALL });
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }];
    mockThreadRow = { id: 'th1' };
    mockDmRows = [{ id: 'm-l', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '4004' } }];
    const r = await executeAction({ id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '1001-4004', suggested_text: 'hi' } as any, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('G (b)(c) round 3 NB-3 / NB-5: the own-set is exact, and fails closed', () => {
  const dmAction = { id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '1001-4004', suggested_text: 'hi' } as any;
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map([['content-type', 'application/json']]), json: async () => ({ data: { dm_event_id: '9002' } }), text: async () => JSON.stringify({ data: { dm_event_id: '9002' } }) }) as any);
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, { id: 'sa-legacy', company_id: null, user_id: 'u-old', platform: 'x', platform_user_id: '4004', granted_scopes: ALL });
    mockThreadRow = { id: 'th1' };
    mockDmRows = [{ id: 'm-l', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '4004' } }];
  });
  afterEach(() => fetchSpy.mockRestore());

  it('NB-3: an INACTIVE member’s company-less X account is not "us" (it is a counterpart: the conversation is open)', async () => {
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }, { user_id: 'u-old', company_id: 'co-a', status: 'inactive' }];
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: true });
  });
  it('CRITICAL NB-3: a members read failure -> DM_CONVERSATION_CHECK_UNAVAILABLE, nothing sent', async () => {
    mockMembersFail = true;
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL round 4 NB-d: a company with MANY members (2,500, paged) is not blocked, and a member’s company-less account deep in the list is still "us"', async () => {
    mockMembers = Array.from({ length: 2500 }, (_, i) => ({ user_id: `u-${i}`, company_id: 'co-a', status: 'active' }));
    // the legacy account belongs to the LAST member (page 3, chunk 13): it must still be found -> its DM is not consent
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-0' }, { id: 'sa-legacy', company_id: null, user_id: 'u-2499', platform: 'x', platform_user_id: '4004', granted_scopes: ALL });
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL NB-5: above the HARD cap -> fail closed (DM_CONVERSATION_CHECK_UNAVAILABLE) with the reason logged, never a partial own-set', async () => {
    const { COMPANY_OWN_X_IDS_CAP } = require('../../services/engagement/xEngagementIngestion');
    mockMembers = Array.from({ length: COMPANY_OWN_X_IDS_CAP + 1 }, (_, i) => ({ user_id: `u-${i}`, company_id: 'co-a', status: 'active' }));
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[twitterConnector] DM consent check unavailable', expect.objectContaining({ reason: 'over_cap' }));
    err.mockRestore(); warn.mockRestore();
  });
});

describe('G (c) round 5 items 2 + 6: the own-set is never short, and never filtered through a URL list', () => {
  const dmAction = { id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '1001-4004', suggested_text: 'hi' } as any;
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map([['content-type', 'application/json']]), json: async () => ({ data: { dm_event_id: '9003' } }), text: async () => JSON.stringify({ data: { dm_event_id: '9003' } }) }) as any);
    mockThreadRow = { id: 'th1' };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('CRITICAL item 2: the members read answers a blank 404 (204) -> DM_CONVERSATION_CHECK_UNAVAILABLE, never a SHORT own-set that opens the conversation', async () => {
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, { id: 'sa-legacy', company_id: null, user_id: 'u-1', platform: 'x', platform_user_id: '4004', granted_scopes: ALL });
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }];
    mockMembers204 = true;
    mockDmRows = [{ id: 'm-l', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '4004' } }];
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CRITICAL item 6: a company with 1,200 own X accounts is evaluated IN CODE (no not-in id list in the query); a DM from one of them stays closed', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `sa-${String(i).padStart(5, '0')}`, company_id: 'co-a', user_id: 'u-1', platform: 'x', platform_user_id: String(500000 + i), granted_scopes: ALL }));
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, ...many);
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }];
    mockDmRows = [{ id: 'm-own', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: String(500000 + 1199) } }];
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(mockConsentQueries.length).toBeGreaterThan(0);
    expect(mockConsentQueries.every((qq) => qq.nots.every((n) => !n.endsWith(' in')))).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CONTROL item 6: with the same large own-set, a counterpart DM (not us) opens the conversation', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `sa-${String(i).padStart(5, '0')}`, company_id: 'co-a', user_id: 'u-1', platform: 'x', platform_user_id: String(500000 + i), granted_scopes: ALL }));
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, ...many);
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }];
    mockDmRows = [{ id: 'm-them', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '4004' } }];
    const r = await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });
    expect(r).toMatchObject({ success: true });
  });
});

describe('G (c) round 6 NB-1 / NB-2: every consent-gate read fails CLOSED (check unavailable), never a terminal refusal', () => {
  const dmAction = { id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '777-1001', suggested_text: 'hi' } as any;
  let fetchSpy: jest.SpyInstance;
  const ownDm = (i: number) => ({ id: `m-${String(i).padStart(6, '0')}`, thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '1003' } });
  beforeEach(() => {
    fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map([['content-type', 'application/json']]), json: async () => ({ data: { dm_event_id: '9004' } }), text: async () => JSON.stringify({ data: { dm_event_id: '9004' } }) }) as any);
    mockAccounts.splice(0, mockAccounts.length, { ...ACC_A, user_id: 'u-1' }, { ...ACC_A, id: 'sa-a2', platform_user_id: '1003', user_id: 'u-1' });
    mockMembers = [{ user_id: 'u-1', company_id: 'co-a', status: 'active' }];
    mockThreadRow = { id: 'th1' };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  const send = () => executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' });

  it.each([
    ['the sending-account read answers 204', () => { mockSender204 = true; }],
    ['the thread read answers 204', () => { mockThread204 = true; }],
    ['a consent-scan page answers 204', () => { mockDmRows = [ownDm(1)]; mockConsentPageFail = '204'; }],
    ['a consent-scan page answers an error', () => { mockDmRows = [ownDm(1)]; mockConsentPageFail = 'error'; }],
  ] as const)('CRITICAL: %s -> DM_CONVERSATION_CHECK_UNAVAILABLE, nothing sent', async (_label, arrange) => {
    arrange();
    expect(await send()).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CRITICAL: the consent scan over its 20,000-row cap -> DM_CONVERSATION_CHECK_UNAVAILABLE, nothing sent', async () => {
    mockDmRows = Array.from({ length: 20_001 }, (_, i) => ownDm(i));
    expect(await send()).toMatchObject({ success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('multi-page scan: 600 own-account DMs, then a counterpart on page 2 -> open (the DM is sent)', async () => {
    mockDmRows = [...Array.from({ length: 600 }, (_, i) => ownDm(i)), { id: 'm-999999', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '777' } }];
    expect(await send()).toMatchObject({ success: true });
    expect(mockConsentQueries.length).toBeGreaterThanOrEqual(2);
  });
  it('CONTROL: 600 own-account DMs and NO counterpart -> closed (REQUIRES_EXISTING_CONVERSATION), nothing sent', async () => {
    mockDmRows = Array.from({ length: 600 }, (_, i) => ownDm(i));
    expect(await send()).toMatchObject({ success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('round 6 short G item 2: a sender reached BY ID that is not an eligible X account of this company is refused', () => {
  const dmAction = { id: 'a1', tenant_id: 't', organization_id: 'co-a', platform: 'x', action_type: 'dm', target_id: '777-1001', suggested_text: 'hi' } as any;
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async () => ({ ok: true, status: 201, headers: new Map([['content-type', 'application/json']]), json: async () => ({ data: { dm_event_id: '9005' } }), text: async () => JSON.stringify({ data: { dm_event_id: '9005' } }) }) as any);
    mockThreadRow = { id: 'th1' };
    mockDmRows = [{ id: 'm-c', thread_id: 'th1', message_type: 'dm', direction: 'incoming', raw_payload: { kind: 'dm', x_account_id: '1001', x_sender_id: '777' } }];
  });
  afterEach(() => fetchSpy.mockRestore());
  it.each([
    ['a non-X account', { ...ACC_A, platform: 'linkedin' }],
    ['an inactive account', { ...ACC_A, is_active: false }],
    ['a non-numeric platform_user_id', { ...ACC_A, platform_user_id: 'urn:li:person:1' }],
    ['another company’s account (excluded by the SQL filter)', { ...ACC_A, company_id: 'co-b' }],
  ] as const)('CRITICAL: %s -> DM_TOKEN_ACCOUNT_NOT_ELIGIBLE, nothing sent', async (_label, sender) => {
    mockAccounts.splice(0, mockAccounts.length, sender as any);
    expect(await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' })).toMatchObject({ success: false, error: 'DM_TOKEN_ACCOUNT_NOT_ELIGIBLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('CONTROL: the eligible X account of this company with a counterpart DM -> sent', async () => {
    mockAccounts.splice(0, mockAccounts.length, ACC_A);
    expect(await executeAction(dmAction, 'tok', { socialAccountId: 'sa-a' })).toMatchObject({ success: true });
  });
});

describe('NP-3 G F1 / PL-242: X mention counts are null when X gave none (was Number(...) || 0)', () => {
  beforeEach(() => { process.env.X_MENTIONS_INGEST_ENABLED = 'true'; });
  const body = (metrics: Record<string, unknown> | undefined) => ({
    data: [{ id: '31', text: 'hello @brand', author_id: '777', conversation_id: 'c31', created_at: '2026-12-08T10:00:00Z', ...(metrics ? { public_metrics: metrics } : {}) }],
    includes: { users: [{ id: '777', username: 'fan', name: 'Fan' }] },
  });
  const run = async (metrics: Record<string, unknown> | undefined) => {
    const f = xFetch({ '/users/1001/mentions': { body: body(metrics) }, '/users/2002/mentions': { body: { data: [] } } });
    await ingestXEngagement({ fetchImpl: f as any });
    const m = mockMessages.find((r) => r.platform_message_id === '31');
    expect(m).toBeDefined(); // scenario exists: the mention was written
    return { like_count: m!.like_count, reply_count: m!.reply_count };
  };

  it('CRITICAL no public_metrics -> null counts (a stored count is kept by the merge)', async () => {
    expect(await run(undefined)).toEqual({ like_count: null, reply_count: null });
  });
  it('a metric X did not return is null; an explicit 0 it returned is kept', async () => {
    expect(await run({ like_count: 0 })).toEqual({ like_count: 0, reply_count: null });
  });
  it('CONTROL: counts X returned pass through unchanged', async () => {
    expect(await run({ like_count: 5, reply_count: 2 })).toEqual({ like_count: 5, reply_count: 2 });
  });
});
