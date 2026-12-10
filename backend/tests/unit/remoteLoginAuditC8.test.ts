/**
 * C8: sign-in (session-capture) audit through the EXISTING writer (auditEventService.recordAuditEvent -> audit_events;
 * the action is free text, actor_type 'user' / severity info|warning are allowed by the table's CHECKs - no migration).
 * started / succeeded / failed / revoked, one row each, ids and codes only - never a password, cookie, frame or token.
 */
const mockInserts: Array<Record<string, unknown>> = [];
const mockCompanies = new Set<string>(['org-c8']);
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => {
    if (t === 'audit_events') return { insert: async (row: Record<string, unknown>) => { mockInserts.push(row); return { error: null }; } };
    if (t === 'companies') {
      const q: any = { select: () => q, eq: (_k: string, v: string) => { q.v = v; return q; }, maybeSingle: async () => ({ data: mockCompanies.has(q.v) ? { id: q.v } : null, error: null }) };
      return q;
    }
    throw new Error(`unexpected table ${t}`);
  },
}));

import { loginAuditHook } from '../../workers/remoteLoginWiring';

const P = { organization_id: 'org-c8', user_id: 'user-c8', login_session_id: 'ls-c8' } as never;
beforeEach(() => { mockInserts.length = 0; });

describe('C8: sign-in audit events', () => {
  it.each([
    ['started', 'started', null, 'info'],
    ['succeeded', 'saved', 'ACoAAAc8auditMember01', 'info'],
    ['failed', 'identity_unreadable', null, 'warning'],
    ['revoked', 'revoked', null, 'warning'],
  ])('%s -> one audit_events row salesnav_login.%s', async (action, code, memberId, severity) => {
    await loginAuditHook(P)({ action: action as never, code, memberId });
    expect(mockInserts).toHaveLength(1);
    expect(mockInserts[0]).toMatchObject({
      company_id: 'org-c8', actor_user_id: 'user-c8', actor_type: 'user', action: `salesnav_login.${action}`,
      resource_type: 'salesnav_login', resource_id: 'ls-c8', severity,
      metadata: { code, member_id: memberId, login_session_id: 'ls-c8', organization_id: 'org-c8', source: 'salesnav_server_login' },
    });
  });
  it('the metadata carries ONLY the listed keys (no secret field can ride along)', async () => {
    await loginAuditHook(P)({ action: 'succeeded', code: 'saved', memberId: 'ACoAAAc8auditMember01', password: 'x', cookies: ['y'] } as never);
    expect(Object.keys(mockInserts[0].metadata as object).sort()).toEqual(['code', 'login_session_id', 'member_id', 'organization_id', 'source']);
    expect(JSON.stringify(mockInserts)).not.toMatch(/password|cookie|token|frame/i);
  });
  it('an organization that is not a companies row -> company_id null (the FK would drop the row); the id stays in metadata', async () => {
    await loginAuditHook({ organization_id: 'org-not-a-company', user_id: 'u', login_session_id: 'ls' } as never)({ action: 'started', code: 'started', memberId: null });
    expect(mockInserts[0]).toMatchObject({ company_id: null, metadata: expect.objectContaining({ organization_id: 'org-not-a-company' }) });
  });
});
