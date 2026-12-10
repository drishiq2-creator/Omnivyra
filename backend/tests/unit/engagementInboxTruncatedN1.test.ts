/**
 * G N-1: GET /api/engagement/inbox says when its thread read hit the limit (`truncated`), so the page can show counts
 * as lower bounds ("500+"). Real route; getThreads, the membership check and the DB client are doubled.
 */
import { createApiRequestMock, createMockRes } from '../utils';

const mockThreads: { rows: any[] } = { rows: [] };
jest.mock('../../services/engagementThreadService', () => ({ getThreads: jest.fn(async () => mockThreads.rows) }));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: jest.fn(async () => ({ userId: 'u1' })), resolveUserContext: jest.fn() }));
jest.mock('../../db/supabaseClient', () => {
  const chain: any = new Proxy({}, {
    get: (_t, prop) => (prop === 'then'
      ? (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve)
      : () => chain),
  });
  return { supabase: { from: () => chain } };
});

import handler from '../../../pages/api/engagement/inbox';

const thread = (n: number) => ({ thread_id: `t${n}`, platform: 'linkedin', message_count: 1, latest_message_time: new Date().toISOString() });

async function call(limit: number) {
  const req = createApiRequestMock({ method: 'GET', query: { organization_id: 'org-1', limit: String(limit) } });
  const res = createMockRes();
  await handler(req as any, res as any);
  return res as any;
}

describe('inbox truncated flag', () => {
  it('a read that returned the limit is truncated', async () => {
    mockThreads.rows = Array.from({ length: 5 }, (_, i) => thread(i));
    const res = await call(5);
    expect(res.statusCode).toBe(200);
    expect(res.body.truncated).toBe(true);
  });
  it('CONTROL: fewer rows than the limit is not truncated', async () => {
    mockThreads.rows = Array.from({ length: 4 }, (_, i) => thread(i));
    const res = await call(5);
    expect(res.body.truncated).toBe(false);
    expect(res.body.items).toHaveLength(4);
  });
});
