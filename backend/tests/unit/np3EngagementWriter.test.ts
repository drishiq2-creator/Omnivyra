/**
 * NP-3 (native-post engagement, design v2.5 §2): the ONE writer in engagementNormalizationService.
 *
 * Before: insertMessage was a PostgREST upsert of the whole row (every column SET, unknown counts sent as 0, raw_payload
 * replaced), followed by a separate E-10 direction UPDATE, and on error a fallback SELECT that returned the id of a
 * row it had NOT written. Now every message write is ONE call of public.merge_engagement_message (migration
 * 20270316000120; its column rules are pinned against real PostgreSQL in
 * backend/tests/realschema/np3_merge_engagement_message.test.ts). These tests pin the TypeScript side:
 *   - one RPC per message, no table write to engagement_messages, no second write;
 *   - an unknown count is NOT sent (the old `?? 0` turned "unknown" into a real 0 that erased a stored count);
 *   - the RETURNED thread_id (ENG-004 can merge into a row of another thread) is what downstream work uses;
 *   - an RPC error is a failure (null), never "found an id";
 *   - resolveThread: a concurrent create (23505) returns the existing thread, never null; social_account_id is set
 *     only when the thread has none; raw_payload is merged with the origin rule (N8).
 */
type Row = Record<string, any>;
type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, string, unknown]> };

const state: {
  threads: Row[];
  calls: Call[];
  rpc: Array<{ fn: string; args: any }>;
  rpcAnswer: (args: any) => { data: any; error: any };
  insertThreadError: any;
  /** rows another writer creates between resolveThread's select and its insert */
  raceThread: Row | null;
  /** F5: the stored payload never equals the compared string (number / key drift), so a CAS matches no row */
  casNeverMatches: boolean;
} = { threads: [], calls: [], rpc: [], rpcAnswer: () => ({ data: null, error: null }), insertThreadError: null, raceThread: null, casNeverMatches: false };

function table(name: string) {
  const call: Call = { table: name, op: 'select', filters: [] };
  const match = (r: Row) => call.filters.every(([kind, k, v]) => {
    if (kind === 'is') return (r[k] ?? null) === v;
    if (kind === 'eq' && k.includes('::')) return true;
    if (kind === 'eq' && k === 'raw_payload') return !state.casNeverMatches && JSON.stringify(r.raw_payload ?? null) === v;
    return r[k] === v;
  });
  const run = (): { data: any; error: any } => {
    state.calls.push(call);
    if (name !== 'engagement_threads') return { data: null, error: null };
    if (call.op === 'select') {
      const hit = state.threads.filter(match);
      return { data: hit[0] ? { ...hit[0] } : null, error: null };
    }
    if (call.op === 'insert') {
      if (state.raceThread) { state.threads.push(state.raceThread); state.raceThread = null; }
      if (state.insertThreadError) return { data: null, error: state.insertThreadError };
      const row = { id: `t-${state.threads.length + 1}`, raw_payload: {}, social_account_id: null, ...(call.payload as Row) };
      state.threads.push(row);
      return { data: { id: row.id }, error: null };
    }
    if (call.op === 'update') {
      const hit = state.threads.filter(match);
      for (const r of hit) Object.assign(r, call.payload as Row);
      return { data: hit.map((r) => ({ id: r.id })), error: null };
    }
    return { data: null, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: Row) => { call.op = 'insert'; call.payload = p; return b; },
    update: (p: Row) => { call.op = 'update'; call.payload = p; return b; },
    upsert: (p: Row) => { call.op = 'upsert'; call.payload = p; return b; },
    eq: (k: string, v: unknown) => { call.filters.push(['eq', k, v]); return b; },
    is: (k: string, v: unknown) => { call.filters.push(['is', k, v]); return b; },
    in: (k: string, v: unknown) => { call.filters.push(['in', k, v]); return b; },
    single: async () => run(),
    maybeSingle: async () => run(),
    then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
  };
  return b;
}

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (n: string) => table(n),
  ownedDbRpc: async (fn: string, args: any) => { state.rpc.push({ fn, args }); return state.rpcAnswer(args); },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (n: string) => table(n) } }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn(async () => undefined) }));
jest.mock('../../queue/bullmqClient', () => ({ getConversationMemoryRebuildQueue: jest.fn(() => ({})) }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: jest.fn(async () => undefined) }));
jest.mock('../../services/responsePerformanceService', () => ({ incrementReplyFollowup: jest.fn(async () => undefined) }));
const mockLeads = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../services/leadDetectionService', () => ({ processMessageForLeads: (...a: unknown[]) => mockLeads(...a) }));
jest.mock('../../services/engagementConversationIntelligenceService', () => ({ analyzeMessage: jest.fn(async () => undefined) }));
const mockSignals = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../services/communitySignalService', () => ({ analyzeAndStoreSignals: (...a: unknown[]) => mockSignals(...a) }));

import * as writer from '../../services/engagementNormalizationService';
const { insertMessage, resolveThread, syncFromPostComments, syncFromCommunityMessages } = writer;

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const msg = { thread_id: 't-req', source_id: 's-1', author_id: 'a-1', platform: 'facebook', platform_message_id: 'c-1',
  message_type: 'comment' as const, content: 'hi' };

beforeEach(() => {
  state.threads = []; state.calls = []; state.rpc = []; state.insertThreadError = null; state.raceThread = null; state.casNeverMatches = false;
  state.rpcAnswer = (args) => ({ data: [{ id: 'm-1', thread_id: args.p.thread_id }], error: null });
  mockLeads.mockClear(); mockSignals.mockClear();
});

describe('NP-3: a message write is ONE call of merge_engagement_message', () => {
  it('CRITICAL calls the RPC once with the input as p; no table write to engagement_messages', async () => {
    expect(await insertMessage(msg)).toBe('m-1');
    expect(state.rpc).toHaveLength(1);
    expect(state.rpc[0].fn).toBe('merge_engagement_message');
    expect(state.rpc[0].args.p).toMatchObject({ thread_id: 't-req', platform: 'facebook', platform_message_id: 'c-1', content: 'hi' });
    expect(state.calls.filter((c) => c.table === 'engagement_messages')).toEqual([]);
  });

  it('CRITICAL an unknown count is NOT sent (it must never overwrite a stored count); a known 0 is sent', async () => {
    await insertMessage(msg);
    expect('like_count' in state.rpc[0].args.p).toBe(false);
    expect('reply_count' in state.rpc[0].args.p).toBe(false);
    await insertMessage({ ...msg, like_count: 0, reply_count: 3 });
    expect(state.rpc[1].args.p).toMatchObject({ like_count: 0, reply_count: 3 });
  });

  it('no direction is sent unless the caller decided one (the RPC keeps outgoing and applies E-10)', async () => {
    await insertMessage(msg);
    expect('direction' in state.rpc[0].args.p).toBe(false);
    await insertMessage({ ...msg, direction: 'outgoing', actor_type: 'company' });
    expect(state.rpc[1].args.p).toMatchObject({ direction: 'outgoing', actor_type: 'company' });
  });

  it('CRITICAL an RPC error is a failure: null, and no fallback lookup that would report an id it did not write', async () => {
    state.rpcAnswer = () => ({ data: null, error: { code: '40001', message: 'MERGE_ENGAGEMENT_MESSAGE_RACE' } });
    expect(await insertMessage(msg)).toBeNull();
    expect(state.calls.filter((c) => c.table === 'engagement_messages')).toEqual([]);
  });

  it('CRITICAL an empty RPC answer is a failure (null), never a silent success', async () => {
    state.rpcAnswer = () => ({ data: [], error: null });
    expect(await insertMessage(msg)).toBeNull();
    expect(state.rpc).toHaveLength(1); // scenario exists: the RPC was called and answered nothing
  });

  it('mergeMessage returns the RETURNED thread (ENG-004 merged into another thread of the tenant)', async () => {
    state.rpcAnswer = () => ({ data: [{ id: 'm-9', thread_id: 't-existing' }], error: null });
    expect(await writer.mergeMessage(msg)).toEqual({ id: 'm-9', thread_id: 't-existing' });
  });

  it('the conversation-memory rebuild is queued for the RETURNED thread', async () => {
    state.rpcAnswer = () => ({ data: [{ id: 'm-9', thread_id: 't-existing' }], error: null });
    await insertMessage(msg);
    await flush();
    const q = state.calls.find((c) => c.table === 'conversation_memory_rebuild_queue');
    expect((q?.payload as Row)?.thread_id).toBe('t-existing');
  });
});

describe('NP-3: the scheduled poll (syncFromPostComments)', () => {
  const ctx = { platform_post_id: 'post-1', organization_id: 'org-1', platform: 'facebook', scheduled_post_id: 'sp-1' };
  const comment = { platform_comment_id: 'c-1', platform: 'facebook', author_name: 'Ann', content: 'hi' };

  it('CRITICAL a comment without counts sends no counts (was ?? 0); its payload says scheduled_poll', async () => {
    await syncFromPostComments([comment], ctx);
    const p = state.rpc[0].args.p;
    expect('like_count' in p).toBe(false);
    expect('reply_count' in p).toBe(false);
    expect(p.raw_payload).toEqual({ ingest_path: 'scheduled_poll' });
  });

  it('counts the platform gave are sent', async () => {
    await syncFromPostComments([{ ...comment, like_count: 4, reply_count: 0 }], ctx);
    expect(state.rpc[0].args.p).toMatchObject({ like_count: 4, reply_count: 0 });
  });

  it('CRITICAL lead detection gets the RETURNED thread, not the one the poll resolved', async () => {
    state.rpcAnswer = () => ({ data: [{ id: 'm-9', thread_id: 't-existing' }], error: null });
    await syncFromPostComments([comment], ctx);
    await flush();
    expect(mockLeads).toHaveBeenCalledTimes(1);
    expect((mockLeads.mock.calls[0][0] as Row).thread_id).toBe('t-existing');
  });

  it('the thread it resolves is marked origin omnivyra with the scheduled post', async () => {
    await syncFromPostComments([comment], ctx);
    expect(state.threads[0].raw_payload).toEqual({ origin: 'omnivyra', scheduled_post_id: 'sp-1' });
  });
});

describe('NP-3: community sync and the returned thread', () => {
  it('sends no invented 0 counts, and signals + leads use the RETURNED thread', async () => {
    state.rpcAnswer = () => ({ data: [{ id: 'm-9', thread_id: 't-existing' }], error: null });
    await syncFromCommunityMessages(
      [{ thread_id: 'x', message_id: 'cm-1', author: 'Bo', text: 'yo', created_at: '2026-12-01T00:00:00Z', platform: 'discord' }],
      { platform: 'discord', organization_id: 'org-1', channel_id: 'ch-1' },
    );
    await flush();
    const p = state.rpc[0].args.p;
    expect('like_count' in p || 'reply_count' in p).toBe(false);
    expect((mockSignals.mock.calls[0][0] as Row).thread_id).toBe('t-existing');
    expect((mockLeads.mock.calls[0][0] as Row).thread_id).toBe('t-existing');
  });
});

describe('NP-3: resolveThread', () => {
  const t = { platform: 'facebook', platform_thread_id: 'post-1', source_id: 's-1', organization_id: 'org-1' };

  it('CRITICAL a concurrent create (23505 on insert) returns the EXISTING thread, never null', async () => {
    state.raceThread = { id: 't-other', platform: 'facebook', platform_thread_id: 'post-1', organization_id: 'org-1', raw_payload: {} };
    state.insertThreadError = { code: '23505', message: 'duplicate key value violates unique constraint' };
    expect(await resolveThread(t)).toBe('t-other');
  });

  it('CONTROL: any other insert error is still a failure (null)', async () => {
    state.insertThreadError = { code: '42501', message: 'permission denied' };
    expect(await resolveThread(t)).toBeNull();
  });

  it('a new thread is created with the given social_account_id and raw_payload', async () => {
    const id = await resolveThread({ ...t, social_account_id: 'sa-1', raw_payload: { origin: 'native' } });
    const row = state.threads.find((r) => r.id === id)!;
    expect(row.social_account_id).toBe('sa-1');
    expect(row.raw_payload).toEqual({ origin: 'native' });
  });

  it('social_account_id is set on an existing thread only when it has none', async () => {
    state.threads.push({ id: 't-1', ...t, social_account_id: null, raw_payload: {} });
    await resolveThread({ ...t, social_account_id: 'sa-1' });
    expect(state.threads[0].social_account_id).toBe('sa-1');
    await resolveThread({ ...t, social_account_id: 'sa-2' });
    expect(state.threads[0].social_account_id).toBe('sa-1');
    const upd = state.calls.filter((c) => c.op === 'update' && c.table === 'engagement_threads');
    expect(upd.every((c) => c.filters.some(([k, col, v]) => k === 'is' && col === 'social_account_id' && v === null))).toBe(true);
  });

  it('CONTROL: an existing thread whose payload would not change is not written at all (no write per poll)', async () => {
    state.threads.push({ id: 't-1', ...t, social_account_id: 'sa-1', raw_payload: { origin: 'omnivyra', scheduled_post_id: 'sp-1' } });
    await resolveThread({ ...t, social_account_id: 'sa-1', raw_payload: { origin: 'omnivyra', scheduled_post_id: 'sp-1' } });
    expect(state.calls.filter((c) => c.op === 'update')).toEqual([]);
  });

  it('the payload write is a compare-and-swap on the payload that was read', async () => {
    state.threads.push({ id: 't-1', ...t, raw_payload: { post_body: 'x' } });
    await resolveThread({ ...t, raw_payload: { origin: 'native' } });
    expect(state.threads[0].raw_payload).toEqual({ post_body: 'x', origin: 'native' });
    const upd = state.calls.find((c) => c.op === 'update')!;
    expect(upd.filters).toContainEqual(['eq', 'raw_payload', JSON.stringify({ post_body: 'x' })]);
  });
});

describe('NP-3: thread origin rule (N8)', () => {
  const m = writer.mergeThreadPayload;
  it('origin is set once', () => {
    expect(m({}, { origin: 'native' })).toEqual({ origin: 'native' });
    expect(m({ origin: 'omnivyra' }, { origin: 'native' })).toEqual({ origin: 'omnivyra' });
  });
  it("the one upgrade: 'native' -> 'omnivyra' when a scheduled post is seen", () => {
    expect(m({ origin: 'native' }, { origin: 'omnivyra', scheduled_post_id: 'sp-1' }))
      .toEqual({ origin: 'omnivyra', scheduled_post_id: 'sp-1' });
  });
  it('scheduled_post_id is added, never removed or replaced', () => {
    expect(m({ origin: 'omnivyra', scheduled_post_id: 'sp-1' }, { origin: 'native' }))
      .toEqual({ origin: 'omnivyra', scheduled_post_id: 'sp-1' });
    expect(m({ scheduled_post_id: 'sp-1' }, { scheduled_post_id: 'sp-2' })).toEqual({ scheduled_post_id: 'sp-1' });
  });
  it('a NULL stored payload is treated as empty; other keys merge (given wins)', () => {
    expect(m(null, { a: 1 })).toEqual({ a: 1 });
    expect(m({ a: 1, b: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// G follow-up on 3b6806dca..a05ace5f1 (CT 2026-12-11)
// ---------------------------------------------------------------------------------------------------------------

describe('G F2: message_type is sent only when the caller knows it (a default never downgrades a stored reply / dm)', () => {
  const { message_type: _omit, ...unknownType } = msg;

  it('CRITICAL no message_type from the caller -> none in p (the RPC keeps the stored type; a new row is a comment)', async () => {
    await writer.mergeMessage(unknownType as any);
    expect(state.rpc).toHaveLength(1); // scenario exists: the write was made
    expect('message_type' in state.rpc[0].args.p).toBe(false);
  });

  it('a type the caller knows is sent as given', async () => {
    await writer.mergeMessage({ ...msg, message_type: 'reply' });
    expect(state.rpc[0].args.p.message_type).toBe('reply');
  });

  it('CRITICAL the scheduled poll and the community sync do not claim a type they cannot see', async () => {
    await syncFromPostComments([{ platform_comment_id: 'c-1', platform: 'facebook', author_name: 'Ann', content: 'hi' }],
      { platform_post_id: 'post-1', organization_id: 'org-1', platform: 'facebook', scheduled_post_id: 'sp-1' });
    await syncFromCommunityMessages(
      [{ thread_id: 'x', message_id: 'cm-1', author: 'Bo', text: 'yo', created_at: '2026-12-01T00:00:00Z', platform: 'discord' }],
      { platform: 'discord', organization_id: 'org-1', channel_id: 'ch-1' },
    );
    expect(state.rpc).toHaveLength(2);
    for (const r of state.rpc) expect('message_type' in r.args.p).toBe(false);
  });
});

describe('G F1 (writer end): a null count from the scheduled path is not sent', () => {
  it('CRITICAL like_count / reply_count null -> no key in p; the RPC keeps the stored count', async () => {
    await syncFromPostComments([{ platform_comment_id: 'c-1', platform: 'facebook', author_name: 'Ann', content: 'hi', like_count: null, reply_count: null }],
      { platform_post_id: 'post-1', organization_id: 'org-1', platform: 'facebook', scheduled_post_id: 'sp-1' });
    const p = state.rpc[0].args.p;
    expect('like_count' in p || 'reply_count' in p).toBe(false);
  });
});

describe('G F5 (PL-245 is the real fix): a compare-and-swap that never matches is reported, not mislabelled', () => {
  const t = { platform: 'facebook', platform_thread_id: 'post-1', source_id: 's-1', organization_id: 'org-1' };

  it('CRITICAL every attempt matches no row -> one THREAD_PAYLOAD_CAS_UNMATCHED warn naming the thread; the thread id stands', async () => {
    state.casNeverMatches = true;
    state.threads.push({ id: 't-1', ...t, raw_payload: { origin: 'native', n: 1.0 } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await resolveThread({ ...t, raw_payload: { origin: 'omnivyra', scheduled_post_id: 'sp-1' } })).toBe('t-1');
      expect(state.calls.filter((c) => c.op === 'update')).toHaveLength(3); // scenario exists: three swaps, none matched
      const tagged = warn.mock.calls.filter((a) => String(a[0]).includes('THREAD_PAYLOAD_CAS_UNMATCHED'));
      expect(tagged).toHaveLength(1);
      expect(tagged[0]).toContain('t-1');
    } finally {
      warn.mockRestore();
    }
  });

  it('CONTROL: a swap that matches does not warn', async () => {
    state.threads.push({ id: 't-1', ...t, raw_payload: { origin: 'native' } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await resolveThread({ ...t, raw_payload: { origin: 'omnivyra', scheduled_post_id: 'sp-1' } });
      expect(state.threads[0].raw_payload).toEqual({ origin: 'omnivyra', scheduled_post_id: 'sp-1' });
      expect(warn.mock.calls.some((a) => String(a[0]).includes('THREAD_PAYLOAD_CAS_UNMATCHED'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
