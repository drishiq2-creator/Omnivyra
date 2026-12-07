/**
 * Engagement redesign - POST /api/engagement/thread-seen (owner queue rules 2026-12-07).
 *
 * Against the real route + real engagementThreadSeenService; only the DB seam (ownedDbTable), the membership check and
 * the role read are faked. Proves:
 *   1. read: a row counts only for the SAME latest-message key (a new message = not seen); other companies' rows never;
 *   2. fail safe: an absent table / read error answers available:false and NO seen rows (never hides), and is logged;
 *   3. record: only an active COMPANY_ADMIN records, only threads of THIS company, write-once (ignore duplicates);
 *      control: a non-admin (and a failed role read) records nothing;
 *   4. a failed insert is reported (record_error) and logged, never answered as recorded;
 *   5. a bad body is 400; a refused membership check does nothing.
 */
import { createApiRequestMock, createMockRes } from '../utils';

type Row = Record<string, any>;
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const T1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const T2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const FOREIGN_T = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

const db: {
  seen: Row[]; threads: Row[];
  failRead: { code?: string; message: string } | null;
  failInsert: { message: string } | null;
  upserts: Array<{ rows: Row[]; options: Row }>;
} = { seen: [], threads: [], failRead: null, failInsert: null, upserts: [] };

function makeQuery(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const q: any = {
    select: () => q,
    eq: (col: string, val: unknown) => { filters.push((r) => r[col] === val); return q; },
    in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return q; },
    upsert: (rows: Row[], options: Row) => {
      db.upserts.push({ rows, options });
      if (db.failInsert) return Promise.resolve({ data: null, error: db.failInsert });
      for (const r of rows) {
        if (!db.seen.some((s) => s.organization_id === r.organization_id && s.thread_id === r.thread_id && s.latest_message_key === r.latest_message_key)) {
          db.seen.push({ ...r, first_seen_at: '2026-12-07T10:00:00.000Z' });
        }
      }
      return Promise.resolve({ data: null, error: null });
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      if (table === 'engagement_thread_seen' && db.failRead) {
        return Promise.resolve({ data: null, error: db.failRead }).then(resolve, reject);
      }
      const source = table === 'engagement_thread_seen' ? db.seen : table === 'engagement_threads' ? db.threads : [];
      return Promise.resolve({ data: source.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve, reject);
    },
  };
  return q;
}

const mockRole: { role: string | null } = { role: 'COMPANY_ADMIN' };
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (table: string) => makeQuery(table) }));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async () => ({ userId: 'u-admin' })),
  resolveUserContext: jest.fn(),
}));
jest.mock('../../services/rbacService', () => ({
  getUserRole: jest.fn(async () => ({ role: mockRole.role, error: null })),
  Role: { COMPANY_ADMIN: 'COMPANY_ADMIN', SUPER_ADMIN: 'SUPER_ADMIN' },
}));

import handler from '../../../pages/api/engagement/thread-seen';
import { enforceCompanyAccess } from '../../services/userContextService';
import { getUserRole } from '../../services/rbacService';

async function call(body: unknown) {
  const req = createApiRequestMock({ method: 'POST', body } as any);
  const res = createMockRes();
  await handler(req as any, res as any);
  return res as any;
}

const item = (thread_id: string, seen_key: string, kind = 'message') => ({ thread_id, seen_key, kind });

beforeEach(() => {
  db.seen = [];
  db.threads = [{ id: T1, organization_id: ORG }, { id: T2, organization_id: ORG }, { id: FOREIGN_T, organization_id: OTHER_ORG }];
  db.failRead = null;
  db.failInsert = null;
  db.upserts = [];
  mockRole.role = 'COMPANY_ADMIN';
  (enforceCompanyAccess as jest.Mock).mockImplementation(async () => ({ userId: 'u-admin' }));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('read', () => {
  it('a row counts only for the same latest-message key and the same company', async () => {
    db.seen = [
      { organization_id: ORG, thread_id: T1, latest_message_key: 'id:m1', first_seen_at: '2026-12-01T00:00:00.000Z' },
      { organization_id: OTHER_ORG, thread_id: T2, latest_message_key: 'id:m9', first_seen_at: '2026-12-01T00:00:00.000Z' },
    ];
    const res = await call({ organization_id: ORG, record: false, threads: [item(T1, 'id:m1'), item(T2, 'id:m9')] });
    expect(res.statusCode).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.seen).toEqual([{ thread_id: T1, seen_key: 'id:m1', first_seen_at: '2026-12-01T00:00:00.000Z' }]);
    // a NEW latest message on T1 is not seen
    const next = await call({ organization_id: ORG, record: false, threads: [item(T1, 'id:m2')] });
    expect(next.body.seen).toEqual([]);
  });

  it.each([
    [{ code: '42P01', message: 'relation "public.engagement_thread_seen" does not exist' }],
    [{ code: 'PGRST205', message: 'Could not find the table' }],
    [{ message: 'connection reset' }],
  ])('fail safe: %j answers available:false with no seen rows, logged, and records nothing', async (failure) => {
    db.failRead = failure;
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1')] });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ available: false, seen: [], recorded: 0 });
    expect(db.upserts).toHaveLength(0);
    expect(console.warn).toHaveBeenCalled();
  });
});

describe('record', () => {
  it('a company admin records this company\'s threads only, write-once', async () => {
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1'), item(T2, 'time:2026-12-07T09:00:00.000Z', 'reaction'), item(FOREIGN_T, 'id:x')] });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ available: true, is_admin: true, recorded: 2, record_error: false });
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].options).toMatchObject({ onConflict: 'organization_id,thread_id,latest_message_key', ignoreDuplicates: true });
    expect(db.upserts[0].rows.map((r) => [r.thread_id, r.latest_message_key, r.queue_kind, r.first_seen_by, r.organization_id])).toEqual([
      [T1, 'id:m1', 'message', 'u-admin', ORG],
      [T2, 'time:2026-12-07T09:00:00.000Z', 'reaction', 'u-admin', ORG],
    ]);
    expect(db.upserts[0].rows.some((r) => 'first_seen_at' in r)).toBe(false); // the DB clock sets it
    expect(getUserRole).toHaveBeenCalledWith('u-admin', ORG);
  });

  it('already-seen keys are not re-sent (first_seen_at never moves)', async () => {
    db.seen = [{ organization_id: ORG, thread_id: T1, latest_message_key: 'id:m1', first_seen_at: '2026-12-01T00:00:00.000Z' }];
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1'), item(T2, 'id:m5')] });
    expect(res.body.recorded).toBe(1);
    expect(db.upserts[0].rows.map((r) => r.thread_id)).toEqual([T2]);
    expect(db.seen.find((s) => s.thread_id === T1)?.first_seen_at).toBe('2026-12-01T00:00:00.000Z');
  });

  it.each([['CONTENT_CREATOR'], ['VIEW_ONLY'], [null]])('role %s records nothing (control: admin above records)', async (role) => {
    mockRole.role = role;
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1')] });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ is_admin: false, recorded: 0 });
    expect(db.upserts).toHaveLength(0);
  });

  it('owner 2026-12-07: every answer says whether the caller is a company admin (record:false, even with no threads)', async () => {
    const admin = await call({ organization_id: ORG, record: false, threads: [] });
    expect(admin.statusCode).toBe(200);
    expect(admin.body.is_admin).toBe(true);
    expect(getUserRole).toHaveBeenCalledWith('u-admin', ORG);
    mockRole.role = 'CONTENT_CREATOR';
    const member = await call({ organization_id: ORG, record: false, threads: [item(T1, 'id:m1')] });
    expect(member.body.is_admin).toBe(false);
    expect(db.upserts).toHaveLength(0);
  });

  it('record:false never writes, even for an admin', async () => {
    await call({ organization_id: ORG, record: false, threads: [item(T1, 'id:m1')] });
    expect(db.upserts).toHaveLength(0);
  });

  it('a failed insert is reported and logged, never answered as recorded', async () => {
    db.failInsert = { message: 'insert failed' };
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1')] });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ recorded: 0, record_error: true });
    expect(console.warn).toHaveBeenCalled();
  });
});

describe('input and access', () => {
  it.each([
    [{ record: true, threads: [] }],
    [{ organization_id: ORG, threads: 'x' }],
    [{ organization_id: ORG, threads: [{ thread_id: 'not-a-uuid', seen_key: 'id:m1', kind: 'message' }] }],
    [{ organization_id: ORG, threads: [{ thread_id: T1, seen_key: 'id:m1', kind: 'other' }] }],
    [{ organization_id: ORG, threads: [{ thread_id: T1, seen_key: '', kind: 'message' }] }],
    [{ organization_id: ORG, threads: Array.from({ length: 601 }, () => item(T1, 'id:m1')) }],
  ])('400 for %j', async (body) => {
    const res = await call(body);
    expect(res.statusCode).toBe(400);
    expect(db.upserts).toHaveLength(0);
  });

  it('a refused membership check reads and writes nothing', async () => {
    (enforceCompanyAccess as jest.Mock).mockImplementation(async (input: { res: any }) => { input.res.status(403).json({ error: 'denied' }); return null; });
    db.seen = [{ organization_id: ORG, thread_id: T1, latest_message_key: 'id:m1', first_seen_at: '2026-12-01T00:00:00.000Z' }];
    const res = await call({ organization_id: ORG, record: true, threads: [item(T1, 'id:m1')] });
    expect(res.statusCode).toBe(403);
    expect(res.body.seen).toBeUndefined();
    expect(db.upserts).toHaveLength(0);
  });

  it('GET is 405', async () => {
    const req = createApiRequestMock({ method: 'GET' } as any);
    const res = createMockRes();
    await handler(req as any, res as any);
    expect((res as any).statusCode).toBe(405);
  });
});
