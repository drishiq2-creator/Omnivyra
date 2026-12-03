/**
 * POST /api/company/users (Team Management Invite + Reinvite).
 *  - a re-invite asks the service to supersede the pending invitation;
 *  - the queued email is sent at once (dispatchEmailJobNow) and the response says so;
 *  - a 23505 race answers 409 with a plain message, never the raw constraint text.
 */
export {};

const mockCreateAndSend = jest.fn();
const mockDispatch = jest.fn();
const mockFindOrCreate = jest.fn();

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: jest.fn() } }));
jest.mock('../../services/supabaseAuthService', () => ({ getSupabaseUserFromRequest: jest.fn() }));
jest.mock('../../services/companyContextGuardService', () => ({
  requireCompanyContext: async () => ({ companyId: 'company-1' }),
}));
jest.mock('../../services/rbacService', () => ({
  getUserRole: jest.fn(), getCompanyRoleIncludingInvited: jest.fn(), hasPermission: jest.fn(), isSuperAdmin: jest.fn(),
  Role: { SUPER_ADMIN: 'SUPER_ADMIN', COMPANY_ADMIN: 'COMPANY_ADMIN', CONTENT_CREATOR: 'CONTENT_CREATOR', CONTENT_REVIEWER: 'CONTENT_REVIEWER', CONTENT_PUBLISHER: 'CONTENT_PUBLISHER', VIEW_ONLY: 'VIEW_ONLY' },
}));
jest.mock('../../services/invitationService', () => ({ createAndSendInvitation: (...a: unknown[]) => mockCreateAndSend(...a) }));
jest.mock('../../../pages/api/cron/email-jobs', () => ({ dispatchEmailJobNow: (...a: unknown[]) => mockDispatch(...a) }));
jest.mock('../../services/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock('../../services/domainEligibilityService', () => ({ isNonWorkEmailDomain: async () => false }));
jest.mock('../../apiHandlers/company/usersShared', () => ({
  ensureCompanyAccess: jest.fn(),
  ensureCompanyAdminAccess: async () => ({ userId: 'admin-1', role: 'COMPANY_ADMIN' }),
  findOrCreateUserByEmail: (...a: unknown[]) => mockFindOrCreate(...a),
  insertAuditLog: jest.fn(async () => undefined),
  mapAppRoleToRbac: jest.fn(),
  normalizeInviteRole: (r: string) => r,
  readTargetMembership: async () => ({ ok: true, privileged: false }),
  upsertUserCompanyRole: async () => ({ error: null, code: null }),
}));

import handler from '../../../pages/api/company/users';

function call() {
  const res: any = { statusCode: 0, body: null, setHeader() {}, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  const req: any = {
    method: 'POST', query: {}, headers: { 'idempotency-key': 'idem-1' },
    body: { companyId: 'company-1', email: 'Raina@Example.test', role: 'CONTENT_CREATOR', name: 'Raina Rawat' },
  };
  return (handler as any)(req, res).then(() => res);
}

beforeEach(() => {
  mockCreateAndSend.mockReset();
  mockDispatch.mockReset();
  mockFindOrCreate.mockReset().mockResolvedValue({ id: 'user-1', error: null });
});

it('asks for the pending invitation to be superseded, sends at once, and reports "sent"', async () => {
  mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
  mockDispatch.mockResolvedValue('sent');
  const res = await call();
  expect(res.statusCode).toBe(201);
  expect(mockCreateAndSend).toHaveBeenCalledWith(expect.objectContaining({ email: 'raina@example.test', supersedeActive: true }));
  expect(mockDispatch).toHaveBeenCalledWith('job-1');
  expect(res.body).toMatchObject({ success: true, invitationId: 'inv-1', message: 'Invitation sent' });
});

it('passes the inviter-supplied name for a newly created user', async () => {
  mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
  mockDispatch.mockResolvedValue('sent');
  await call();
  expect(mockFindOrCreate).toHaveBeenCalledWith('raina@example.test', 'Raina Rawat');
});

it('when the immediate send does not happen, says the email is queued (never claims "sent")', async () => {
  mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
  mockDispatch.mockResolvedValue('not_claimed');
  const res = await call();
  expect(res.statusCode).toBe(201);
  expect(res.body.message).toMatch(/queued/i);
});

it('a replayed email job is not dispatched again', async () => {
  mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: true, replayed: true });
  const res = await call();
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(res.body.message).toMatch(/queued/i);
});

it('a 23505 race answers 409 with a plain message, not the raw constraint text', async () => {
  mockCreateAndSend.mockRejectedValue(Object.assign(
    new Error('duplicate key value violates unique constraint "invitations_active_unique"'), { code: '23505' },
  ));
  const res = await call();
  expect(res.statusCode).toBe(409);
  expect(JSON.stringify(res.body)).not.toContain('invitations_active_unique');
});

it('CONTROL: a non-23505 failure still takes the previous 400 path', async () => {
  mockCreateAndSend.mockRejectedValue(new Error('INVITATION_NORMALIZE_FAILED:x'));
  const res = await call();
  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe('INVITATION_NORMALIZE_FAILED:x');
});
