/**
 * E2-B1 — syncFromPostComments carries a row's raw_payload (X reply-target
 * fields) into engagement_messages.raw_payload.
 *
 * Before this fix PostCommentRowForSync had no raw_payload field and the
 * insertMessage call did not pass one, so `raw_payload.x` built by the X
 * normaliser was dropped and every message row was written with NULL.
 *
 * Drives the REAL syncFromPostComments -> resolveSource/resolveAuthor/
 * resolveThread -> insertMessage chain over a recording fake of ownedDbTable,
 * and reads the exact row handed to the engagement_messages upsert.
 *
 * Tenant scoping: the message's tenant is its thread (resolved with the
 * context's organization_id; the DB trigger from migration 20261221000000
 * derives/validates engagement_messages.organization_id from the thread). The
 * tenant test asserts each message lands on ITS org's thread and carries only
 * the raw_payload of the row being inserted, never another batch's or row's.
 */

type Row = Record<string, any>;

const db = {
  tables: {} as Record<string, Row[]>,
  upserts: [] as Array<{ table: string; row: Row }>,
};
let seq = 0;
const rowsOf = (t: string) => (db.tables[t] ??= []);

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const st: { eq: Array<[string, unknown]>; is: Array<[string, unknown]>; ins: Array<[string, unknown[]]>; write: Row | null; upsert: boolean } =
      { eq: [], is: [], ins: [], write: null, upsert: false };
    const run = async (): Promise<{ data: any; error: null }> => {
      await Promise.resolve();
      if (st.write) {
        const created = { id: `${table}-${++seq}`, ...st.write };
        if (st.upsert) db.upserts.push({ table, row: { ...st.write } });
        rowsOf(table).push(created);
        return { data: [created], error: null };
      }
      const found = rowsOf(table).filter((r) =>
        st.eq.every(([c, v]) => r[c] === v)
        && st.is.every(([c, v]) => (r[c] ?? null) === v)
        && st.ins.every(([c, vs]) => vs.includes(r[c])));
      return { data: found, error: null };
    };
    const b: any = {
      select: () => b,
      eq: (c: string, v: unknown) => { st.eq.push([c, v]); return b; },
      is: (c: string, v: unknown) => { st.is.push([c, v]); return b; },
      in: (c: string, vs: unknown[]) => { st.ins.push([c, vs]); return b; },
      insert: (r: Row) => { st.write = r; return b; },
      upsert: (r: Row) => { st.write = r; st.upsert = true; return b; },
      maybeSingle: async () => { const { data } = await run(); return { data: data[0] ?? null, error: null }; },
      single: async () => { const { data } = await run(); return { data: data[0] ?? null, error: null }; },
      then: (ok: any, bad?: any) => run().then(ok, bad),
    };
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn(async () => undefined) }));
jest.mock('../../queue/bullmqClient', () => ({ getConversationMemoryRebuildQueue: jest.fn(() => ({})) }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: jest.fn(async () => undefined) }));
jest.mock('../../services/engagementConversationIntelligenceService', () => ({ analyzeMessage: jest.fn(async () => undefined) }));
jest.mock('../../services/leadDetectionService', () => ({ processMessageForLeads: jest.fn(async () => undefined) }));
jest.mock('../../services/responsePerformanceService', () => ({ incrementReplyFollowup: jest.fn(async () => undefined) }));

import { syncFromPostComments, type PostCommentRowForSync } from '../../services/engagementNormalizationService';

const ORG_A = 'org-' + 'a'.repeat(8);
const ORG_B = 'org-' + 'b'.repeat(8);

const xPayload = (n: string) => ({
  x: { in_reply_to_user_id: `uid-${n}`, conversation_id: `conv-${n}`, author_id: `auth-${n}` },
});

function row(id: string, extra: Partial<PostCommentRowForSync> = {}): PostCommentRowForSync {
  return {
    platform_comment_id: id,
    platform: 'x',
    author_name: `name-${id}`,
    author_username: `user-${id}`,
    content: `content-${id}`,
    platform_created_at: '2026-11-29T00:00:00.000Z',
    ...extra,
  };
}

const ctx = (org: string | null, post: string) => ({
  platform_post_id: post,
  organization_id: org,
  platform: 'x',
  scheduled_post_id: `sp-${post}`,
});

const messageRow = (platformMessageId: string) => {
  const hits = db.upserts.filter((u) => u.table === 'engagement_messages' && u.row.platform_message_id === platformMessageId);
  expect(hits).toHaveLength(1);
  return hits[0].row;
};
const threadOf = (id: string) => rowsOf('engagement_threads').find((t) => t.id === id);

beforeEach(() => {
  db.tables = {};
  db.upserts = [];
  seq = 0;
});

describe('E2-B1 — raw_payload persistence through syncFromPostComments', () => {
  test('a row carrying raw_payload.x is persisted with exactly those fields', async () => {
    const res = await syncFromPostComments([row('c1', { raw_payload: xPayload('1') })], ctx(ORG_A, 'p1'));
    expect(res).toEqual({ synced: 1, errors: 0 });
    expect(messageRow('c1').raw_payload).toEqual({
      x: { in_reply_to_user_id: 'uid-1', conversation_id: 'conv-1', author_id: 'auth-1' },
    });
  });

  test('control: a row WITHOUT raw_payload persists null, as before', async () => {
    const res = await syncFromPostComments([row('c2')], ctx(ORG_A, 'p2'));
    expect(res).toEqual({ synced: 1, errors: 0 });
    const m = messageRow('c2');
    expect('raw_payload' in m).toBe(true);
    expect(m.raw_payload).toBeNull();
    // The rest of the row is unchanged by the new field.
    expect(m).toMatchObject({ platform: 'x', platform_message_id: 'c2', message_type: 'comment', content: 'content-c2' });
  });

  test('control: explicit raw_payload: null also persists null', async () => {
    await syncFromPostComments([row('c3', { raw_payload: null })], ctx(ORG_A, 'p3'));
    expect(messageRow('c3').raw_payload).toBeNull();
  });

  test('tenant isolation: raw_payload comes only from the row being inserted, on its own org thread', async () => {
    // Org A batch: one row with a payload, one without (no leakage between rows).
    await syncFromPostComments(
      [row('a-with', { raw_payload: xPayload('A') }), row('a-without')],
      ctx(ORG_A, 'shared-post'),
    );
    // Org B batch on the SAME platform post id: its own payload, and a row without.
    await syncFromPostComments(
      [row('b-with', { raw_payload: xPayload('B') }), row('b-without')],
      ctx(ORG_B, 'shared-post'),
    );

    const aWith = messageRow('a-with');
    const aWithout = messageRow('a-without');
    const bWith = messageRow('b-with');
    const bWithout = messageRow('b-without');

    // Positive: each payload persisted on its own row (fails before the fix).
    expect(aWith.raw_payload).toEqual(xPayload('A'));
    expect(bWith.raw_payload).toEqual(xPayload('B'));
    // No crossing between rows or tenants.
    expect(aWithout.raw_payload).toBeNull();
    expect(bWithout.raw_payload).toBeNull();
    expect(JSON.stringify(bWith.raw_payload)).not.toContain('-A');
    expect(JSON.stringify(aWith.raw_payload)).not.toContain('-B');

    // Scoping unchanged: two distinct threads, one per org, each message on its org's thread.
    expect(threadOf(aWith.thread_id)?.organization_id).toBe(ORG_A);
    expect(threadOf(aWithout.thread_id)?.organization_id).toBe(ORG_A);
    expect(threadOf(bWith.thread_id)?.organization_id).toBe(ORG_B);
    expect(threadOf(bWithout.thread_id)?.organization_id).toBe(ORG_B);
    expect(aWith.thread_id).not.toBe(bWith.thread_id);
  });
});
