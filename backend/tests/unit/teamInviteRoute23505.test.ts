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
const mockAudit = jest.fn(async (_: unknown) => undefined);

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
  insertAuditLog: (a: unknown) => mockAudit(a),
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
  mockAudit.mockClear();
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

// #513 G NB-3 (2026-12-09): a tenant must never name a GLOBAL user. users.name is shared across every company the
// person later joins, so a new stub user is created from the email alone; the inviter's text is not passed.
it('never passes the inviter-supplied name to the global user record', async () => {
  mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
  mockDispatch.mockResolvedValue('sent');
  await call();
  expect(mockFindOrCreate).toHaveBeenCalledTimes(1);
  expect(mockFindOrCreate.mock.calls[0]).toEqual(['raina@example.test']);
});

// #513 G B-1 (2026-12-09): the message says what really happened to the email. "queued ... within 10 minutes" was
// shown for dead-lettered jobs (never sent) and for lost provider responses (the cron then sent a SECOND email).
describe('the invite response says what really happened to the email', () => {
  const PROMISE = /queued|within 10 minutes|will go out/i;
  const RETRY_ASK = /try again/i;

  it.each([
    ['sent', /^Invitation sent$/],
  ])('%s -> "Invitation sent"', async (outcome, msg) => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue(outcome);
    const res = await call();
    expect(res.statusCode).toBe(201);
    expect(res.body.message).toMatch(msg);
    expect(res.body.delivery).toBe('sent');
  });

  it('not_sent (dead-lettered, it will never go out) says the email could not be sent and offers Reinvite as a deliberate action', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue('not_sent');
    const res = await call();
    expect(res.statusCode).toBe(201);
    expect(res.body.delivery).toBe('not_sent');
    expect(res.body.message).toMatch(/could not be sent/i);
    expect(res.body.message).toMatch(/Reinvite/);
    expect(res.body.message).not.toMatch(PROMISE);
  });

  // #513 G B-NB2: an invitation that was accepted or replaced before its email left is not a failed send, and offering
  // Reinvite would invite a redundant (or duplicate) invitation.
  it('no_longer_pending (accepted or replaced) says so and never offers Reinvite', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue('no_longer_pending');
    const res = await call();
    expect(res.statusCode).toBe(201);
    expect(res.body.delivery).toBe('no_longer_pending');
    expect(res.body.message).toMatch(/no longer pending/i);
    expect(res.body.message).toMatch(/accepted or replaced/i);
    expect(res.body.message).not.toMatch(/Reinvite/);
    expect(res.body.message).not.toMatch(PROMISE);
    expect(res.body.message).not.toMatch(RETRY_ASK);
  });

  it('retry_queued (failed BEFORE the provider call, the cron retries) may say it will be retried', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue('retry_queued');
    const res = await call();
    expect(res.body.delivery).toBe('retry_queued');
    expect(res.body.message).toMatch(/retried automatically/i);
    expect(res.body.message).not.toMatch(/Invitation sent/);
  });

  it('unconfirmed (the provider call may have gone out) makes no promise and never asks to try again', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue('unconfirmed');
    const res = await call();
    expect(res.statusCode).toBe(201);
    expect(res.body.delivery).toBe('unconfirmed');
    expect(res.body.message).toMatch(/could not confirm/i);
    expect(res.body.message).not.toMatch(PROMISE);
    expect(res.body.message).not.toMatch(RETRY_ASK);
  });

  it('a replayed request is not dispatched again and its delivery is unconfirmed (no promise)', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: true, replayed: true });
    const res = await call();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(res.body.delivery).toBe('unconfirmed');
    expect(res.body.message).not.toMatch(PROMISE);
  });

  it('an unknown dispatch answer is treated as unconfirmed, never as sent or queued', async () => {
    mockCreateAndSend.mockResolvedValue({ id: 'inv-1', emailJobId: 'job-1', emailJobReplayed: false, replayed: false });
    mockDispatch.mockResolvedValue('something-new');
    const res = await call();
    expect(res.body.delivery).toBe('unconfirmed');
  });
});

it('a 23505 race answers 409 with a plain message, not the raw constraint text', async () => {
  mockCreateAndSend.mockRejectedValue(Object.assign(
    new Error('duplicate key value violates unique constraint "invitations_active_unique"'), { code: '23505' },
  ));
  const res = await call();
  expect(res.statusCode).toBe(409);
  expect(JSON.stringify(res.body)).not.toContain('invitations_active_unique');
  // #513 G NB-6: the audit row never stores the raw constraint text either
  const failed = mockAudit.mock.calls.map((c) => c[0] as { action: string; metadata: unknown }).find((a) => a.action === 'INVITE_FAILED');
  expect(failed).toBeTruthy();
  expect(JSON.stringify(failed!.metadata)).not.toContain('invitations_active_unique');
  expect(JSON.stringify(failed!.metadata)).not.toContain('duplicate key');
});

// #513 G B-NB1: a non-23505 failure still answers 400, but with a fixed message and a stable code, never the raw
// error text (it can carry database detail such as relation names or row values).
it('a non-23505 failure answers 400 with a fixed message and a code, never the raw error text', async () => {
  mockCreateAndSend.mockRejectedValue(new Error('INVITATION_NORMALIZE_FAILED:permission denied for table invitations'));
  const res = await call();
  expect(res.statusCode).toBe(400);
  expect(res.body.code).toBe('INVITATION_NORMALIZE_FAILED');
  expect(res.body.error).toMatch(/invitation could not be created/i);
  expect(JSON.stringify(res.body)).not.toMatch(/permission denied|table invitations/);
});

it('a failure with no recognisable code answers the generic FAILED_TO_INVITE_USER code', async () => {
  mockCreateAndSend.mockRejectedValue(new Error('socket hang up'));
  const res = await call();
  expect(res.statusCode).toBe(400);
  expect(res.body.code).toBe('FAILED_TO_INVITE_USER');
  expect(JSON.stringify(res.body)).not.toContain('socket hang up');
});

// #513 CI (2026-12-10): the earlier invitation's fate after a failed re-invite is part of the answer and the audit.
describe('the earlier invitation (previousInvitation) is never left implied', () => {
  const failWith = (message: string, previousInvitation: string, extra: Record<string, unknown> = {}) =>
    mockCreateAndSend.mockRejectedValue(Object.assign(new Error(message), { previousInvitation }, extra));
  const failedAudit = () => mockAudit.mock.calls.map((c) => c[0] as { action: string; metadata: Record<string, unknown> })
    .find((a) => a.action === 'INVITE_FAILED');

  it('"unconfirmed": 400 says the earlier invitation may no longer work and to send again; audited', async () => {
    failWith('INVITATION_CREATE_FAILED', 'unconfirmed');
    const res = await call();
    expect(res.statusCode).toBe(400);
    expect(res.body.previousInvitation).toBe('unconfirmed');
    expect(res.body.error).toMatch(/earlier invitation for this email may no longer work/i);
    expect(res.body.error).toMatch(/send the invitation again/i);
    expect(failedAudit()!.metadata).toMatchObject({ previous_invitation: 'unconfirmed' });
  });

  it('INVITATION_REPLAY_UNCONFIRMED: never "Nothing was sent" (the first request may have sent it); send again', async () => {
    failWith('INVITATION_REPLAY_UNCONFIRMED', 'unconfirmed');
    const res = await call();
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('INVITATION_REPLAY_UNCONFIRMED');
    expect(res.body.error).not.toMatch(/nothing was sent/i);
    expect(res.body.error).toMatch(/send the invitation again/i);
    expect(failedAudit()!.metadata).toMatchObject({ error: 'INVITATION_REPLAY_UNCONFIRMED', previous_invitation: 'unconfirmed' });
  });

  it('CONTROL "restored": the plain message, no "may no longer work"; previousInvitation reported', async () => {
    failWith('INVITATION_CREATE_FAILED', 'restored');
    const res = await call();
    expect(res.body.error).toBe('The invitation could not be created. Nothing was sent.');
    expect(res.body.previousInvitation).toBe('restored');
    expect(failedAudit()!.metadata).toMatchObject({ previous_invitation: 'restored' });
  });

  it('a 23505 race also carries previousInvitation', async () => {
    failWith('duplicate key value violates unique constraint "invitations_active_unique"', 'not_restored_newer_exists', { code: '23505' });
    const res = await call();
    expect(res.statusCode).toBe(409);
    expect(res.body.previousInvitation).toBe('not_restored_newer_exists');
  });
});

// #513 G2 N3 (CT 2026-12-10): an insert whose answer was lost may HAVE created the invitation.
it('INVITATION_CREATE_UNCONFIRMED: "may have been created; check the team list", never "not created / Nothing was sent"', async () => {
  mockCreateAndSend.mockRejectedValue(Object.assign(new Error('INVITATION_CREATE_UNCONFIRMED'), { previousInvitation: 'restored' }));
  const res = await call();
  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  expect(res.body.code).toBe('INVITATION_CREATE_UNCONFIRMED');
  expect(res.body.error).toBe('The invitation may have been created. Check the team list before sending again.');
  expect(res.body.error).not.toMatch(/could not be created|nothing was sent/i);
});
