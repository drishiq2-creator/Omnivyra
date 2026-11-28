/**
 * TPIG Phase B Workstream F: the /api/integration-governance/* routes.
 *
 * Real code under test: the six route handlers, acceptanceService (accept / withdraw / request), the ledger reads and
 * writes (integrationAgreementLedger), isTenantCompanyAdmin, the history builder, the post-commit registry and the
 * admin notifier. Faked: the database (in-memory FakeTpigDb behind ownedDbTable/ownedDbRpc), the session guard
 * (membership read from the same fake table, so a non-member is refused exactly as requireTenantAccess does), the
 * catalogue (approved SYNTHETIC agreements - the repository has none approved), and createUserNotification.
 *
 * Every passing assertion is paired with a control that must fail / refuse.
 */
import { FakeTpigDb } from '../helpers/fakeTpigDb';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MEMBER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ADMIN_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

const mockDb = new FakeTpigDb();
let mockUser = ADMIN_A;
let mockCat: unknown = null;
const mockNotifications: Array<Record<string, unknown>> = [];
const mockSigner = jest.fn();

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => mockDb.table(t),
  ownedDbRpc: (fn: string, args: Record<string, unknown>) => mockDb.rpc(fn, args),
}));
jest.mock('../../services/capabilityCacheService', () => ({
  invalidateCapabilityAggregate: () => undefined, getCachedCapabilityAggregate: jest.fn(), clearCapabilityCache: () => undefined,
  getCapabilityCacheStats: () => ({}),
}));
jest.mock('../../services/userNotificationService', () => ({
  createUserNotification: async (n: Record<string, unknown>) => { mockNotifications.push(n); },
}));
jest.mock('../../security/TenantGuard', () => ({
  // Same contract as requireTenantAccess: membership of the REQUESTED company or a written 403 and null.
  requireTenantAccess: async (_req: unknown, res: { status: (c: number) => { json: (b: unknown) => unknown } }, companyId: unknown) => {
    const member = mockDb.tables.user_company_roles.some((r) => r.user_id === mockUser && r.company_id === companyId && r.status === 'active');
    if (!member) { res.status(403).json({ error: 'Tenant access denied', code: 'NOT_A_MEMBER' }); return null; }
    return { userId: mockUser, supabaseUid: 'sb', organizationId: companyId, role: null, bypass: false, isPlatformSuperAdmin: false };
  },
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: () => mockCat };
});

import acceptHandler from '../../../pages/api/integration-governance/accept';
import requestHandler from '../../../pages/api/integration-governance/request';
import withdrawHandler from '../../../pages/api/integration-governance/withdraw';
import historyHandler from '../../../pages/api/integration-governance/history';
import documentHandler from '../../../pages/api/integration-governance/document';
import agreementsHandler from '../../../pages/api/integration-governance/agreements';
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import { registerSignedDocumentUrlProvider } from '../../services/tpig/documentUrlProvider';
import { __resetPostCommitHooksForTests, registerPostCommitHook } from '../../services/tpig/postCommitHooks';

const linkedin = (version = 'v1', body = 'Synthetic LinkedIn test text.') => ({
  agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version, status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'LinkedIn test agreement',
  sections: [{ heading: 'Synthetic', body }], scopes: ['openid'],
});
const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'General test', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };
const buildCat = (li = linkedin()) =>
  loadAgreementCatalogue(catalogueJson as never, [general, li] as never);

type Res = { statusCode?: number; body?: Record<string, unknown> };
function call(h: unknown, method: string, query: Record<string, unknown>, body?: unknown): Promise<Res> {
  const out: Res = {};
  const res = {
    status(c: number) { out.statusCode = c; return res; },
    json(b: Record<string, unknown>) { out.body = b; return res; },
    setHeader() { return res; }, end() { return res; },
  };
  return (h as (q: unknown, s: unknown) => Promise<unknown>)({ method, query, body, headers: {} }, res).then(() => out);
}

const acceptBody = (over: Record<string, unknown> = {}) => {
  const a = parseAgreement(linkedin() as never);
  return {
    kind: 'provider', providerKey: 'social:linkedin', shownVersion: a.version, shownTextSha256: a.textSha256,
    legalCompanyName: 'Synthetic Co Ltd', authorityConfirmed: true, acceptedByName: 'Ada Admin', timezone: 'Europe/London',
    idempotencyKey: 'test-key-0001', ...over,
  };
};

const ENV_KEY = 'TPIG_ACCEPTANCE_ENABLED';
const savedEnv = process.env[ENV_KEY];

beforeEach(() => {
  for (const k of Object.keys(mockDb.tables)) mockDb.tables[k] = [];
  mockDb.failTable = null;
  mockDb.calls = [];
  mockDb.tables.user_company_roles.push(
    { user_id: ADMIN_A, company_id: ORG_A, role: 'COMPANY_ADMIN', status: 'active' },
    { user_id: ADMIN_A2, company_id: ORG_A, role: 'ADMIN', status: 'active' },
    { user_id: MEMBER_A, company_id: ORG_A, role: 'CONTENT_CREATOR', status: 'active' },
    { user_id: ADMIN_B, company_id: ORG_B, role: 'COMPANY_ADMIN', status: 'active' },
  );
  mockUser = ADMIN_A;
  mockCat = buildCat();
  mockNotifications.length = 0;
  mockSigner.mockReset();
  registerSignedDocumentUrlProvider(null);
  __resetPostCommitHooksForTests();
  process.env[ENV_KEY] = 'true';
});
afterAll(() => { if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv; });

async function acceptAs(user: string, org: string, over: Record<string, unknown> = {}) {
  mockUser = user;
  return call(acceptHandler, 'POST', { companyId: org }, acceptBody(over));
}

describe('review SF-4: the READ routes are behind the same gate', () => {
  it.each([[undefined], ['TRUE'], ['false']])('value %p -> agreements/history/document answer 404 and read nothing', async (v) => {
    if (v === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = v;
    const ag = await call(agreementsHandler, 'GET', { companyId: ORG_A });
    const h = await call(historyHandler, 'GET', { companyId: ORG_A });
    const d = await call(documentHandler, 'GET', { companyId: ORG_A, documentId: '99999999-9999-4999-8999-999999999999' });
    expect([ag.statusCode, h.statusCode, d.statusCode]).toEqual([404, 404, 404]);
    expect(mockDb.calls).toHaveLength(0);
  });
  it('CONTROL: with the gate open the same reads answer 200', async () => {
    expect((await call(agreementsHandler, 'GET', { companyId: ORG_A })).statusCode).toBe(200);
    expect((await call(historyHandler, 'GET', { companyId: ORG_A })).statusCode).toBe(200);
  });
});

describe('gate: TPIG_ACCEPTANCE_ENABLED must be exactly "true"', () => {
  it.each([[undefined], [''], ['TRUE'], ['1'], [' true'], ['yes'], ['false']])('value %p -> accept/request/withdraw answer 404 and write nothing', async (v) => {
    if (v === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = v;
    const a = await acceptAs(ADMIN_A, ORG_A);
    mockUser = MEMBER_A;
    const r = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: 'social:linkedin' });
    mockUser = ADMIN_A;
    const w = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: '99999999-9999-4999-8999-999999999999' });
    expect([a.statusCode, r.statusCode, w.statusCode]).toEqual([404, 404, 404]);
    expect(mockDb.tables.consent_records).toHaveLength(0);
    expect(mockDb.tables.integration_agreement_requests).toHaveLength(0);
    expect(mockNotifications).toHaveLength(0);
  });

  it('control: exactly "true" opens the same three routes', async () => {
    const a = await acceptAs(ADMIN_A, ORG_A);
    expect(a.statusCode).toBe(201);
    mockUser = MEMBER_A;
    const r = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: 'social:hubspot_not_real' });
    expect(r.statusCode).toBe(400); // reached the service (unknown provider), not the 404 gate
    mockUser = ADMIN_A;
    const w = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: a.body!.consentRecordId });
    expect(w.statusCode).toBe(200);
  });
});

describe('accept', () => {
  it('a Company Admin accepts with the declaration: one consent row + one document, tenant and user from the session', async () => {
    const r = await acceptAs(ADMIN_A, ORG_A, { organizationId: ORG_B, userId: ADMIN_B });
    expect(r.statusCode).toBe(201);
    expect(mockDb.tables.consent_records).toHaveLength(1);
    const doc = mockDb.tables.integration_agreement_documents[0];
    expect(doc).toMatchObject({ organization_id: ORG_A, accepted_by: ADMIN_A, legal_company_name: 'Synthetic Co Ltd', accepted_timezone: 'Europe/London' });
    expect(doc.authority_declaration).toBe('I confirm that I am authorised to accept this agreement and bind Synthetic Co Ltd to its applicable terms.');
    expect(r.body!.postCommit).toEqual({ resolve_pending_request: 'ok' });
  });

  it('control: the same request WITHOUT the declaration tick is refused (400) and records nothing', async () => {
    for (const authorityConfirmed of [false, 'true', undefined, 1]) {
      const r = await acceptAs(ADMIN_A, ORG_A, { authorityConfirmed });
      expect(r.statusCode).toBe(400);
      expect(r.body).toMatchObject({ code: 'authority_not_confirmed' });
    }
    expect(mockDb.tables.consent_records).toHaveLength(0);
  });

  it('a non-admin member cannot accept (403 not_company_admin), nothing recorded', async () => {
    const r = await acceptAs(MEMBER_A, ORG_A);
    expect(r.statusCode).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_company_admin' });
    expect(mockDb.tables.consent_records).toHaveLength(0);
  });

  it('an admin of company B cannot accept for company A (guard 403), nothing recorded', async () => {
    const r = await acceptAs(ADMIN_B, ORG_A);
    expect(r.statusCode).toBe(403);
    expect(r.body).toMatchObject({ code: 'NOT_A_MEMBER' });
    expect(mockDb.tables.consent_records).toHaveLength(0);
  });

  it.each([
    [{ shownTextSha256: '0'.repeat(64) }, 409, 'stale_text'],
    [{ legalCompanyName: '  ' }, 400, 'legal_name_required'],
    [{ timezone: 'Mars/Olympus' }, 400, 'invalid_timezone'],
    [{ kind: 'general', providerKey: undefined, shownVersion: 'g1', shownTextSha256: parseAgreement(general as never).textSha256 }, 409, 'platform_selection_unresolved'],
  ])('refusal mapping %p -> %i %s', async (over, status, code) => {
    const r = await acceptAs(ADMIN_A, ORG_A, over);
    expect(r.statusCode).toBe(status);
    expect(r.body).toMatchObject({ code });
  });

  it('membership unreadable -> 503 membership_unknown (never "not admin")', async () => {
    mockDb.failTable = 'user_company_roles';
    // The guard mock reads the array directly, so it still admits; the service read fails.
    const r = await acceptAs(ADMIN_A, ORG_A);
    expect(r.statusCode).toBe(503);
    expect(r.body).toMatchObject({ code: 'membership_unknown' });
  });

  it('post-commit hooks run by slot name and in order; a failing hook never undoes the acceptance', async () => {
    const order: string[] = [];
    registerPostCommitHook('document_render', () => ({ name: 'ignored', run: async () => { order.push('document_render'); throw new Error('render down'); } }));
    registerPostCommitHook('acceptance_email', () => ({ name: 'x', run: async () => { order.push('acceptance_email'); } }));
    const r = await acceptAs(ADMIN_A, ORG_A);
    expect(r.statusCode).toBe(201);
    expect(order).toEqual(['document_render', 'acceptance_email']);
    expect(r.body!.postCommit).toEqual({ document_render: 'failed', resolve_pending_request: 'ok', acceptance_email: 'ok' });
    expect(mockDb.tables.consent_records).toHaveLength(1);
  });

  it('control: an unknown slot cannot be registered', () => {
    expect(() => registerPostCommitHook('resolve_pending_request' as never, () => ({ name: 'n', run: async () => undefined }))).toThrow();
  });
});

describe('request from admins', () => {
  it('a non-admin member can request: one pending row, every active COMPANY_ADMIN/ADMIN of THAT company notified', async () => {
    mockUser = MEMBER_A;
    const r = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: 'social:linkedin', organizationId: ORG_B });
    expect(r.statusCode).toBe(201);
    expect(mockDb.tables.integration_agreement_requests).toHaveLength(1);
    expect(mockDb.tables.integration_agreement_requests[0]).toMatchObject({ organization_id: ORG_A, requested_by: MEMBER_A, provider_key: 'social:linkedin' });
    expect(mockNotifications.map((n) => n.userId).sort()).toEqual([ADMIN_A, ADMIN_A2].sort());
    expect(mockNotifications.map((n) => n.userId)).not.toContain(ADMIN_B);
    expect(mockNotifications.map((n) => n.userId)).not.toContain(MEMBER_A);
    expect(r.body!.notified).toBe('ok');
  });

  it('control: a user who is not a member of the company cannot request (guard 403)', async () => {
    mockUser = ADMIN_B;
    const r = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: 'social:linkedin' });
    expect(r.statusCode).toBe(403);
    expect(mockDb.tables.integration_agreement_requests).toHaveLength(0);
    expect(mockNotifications).toHaveLength(0);
  });

  it('an admin acceptance resolves the pending request (built-in post-commit hook)', async () => {
    mockUser = MEMBER_A;
    await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: 'social:linkedin' });
    const a = await acceptAs(ADMIN_A, ORG_A);
    expect(mockDb.tables.integration_agreement_requests[0]).toMatchObject({ status: 'accepted', resolved_by: ADMIN_A, consent_record_id: a.body!.consentRecordId });
  });
});

describe('withdraw', () => {
  it('a non-admin cannot withdraw (403); the admin can (200) and the row stays with revoked_at', async () => {
    const a = await acceptAs(ADMIN_A, ORG_A);
    const id = a.body!.consentRecordId;
    mockUser = MEMBER_A;
    const denied = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: id });
    expect(denied.statusCode).toBe(403);
    expect(mockDb.tables.consent_records[0].revoked_at).toBeNull();
    mockUser = ADMIN_A;
    const ok = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: id });
    expect(ok.statusCode).toBe(200);
    expect(mockDb.tables.consent_records).toHaveLength(1);
    expect(mockDb.tables.consent_records[0].revoked_at).toEqual(expect.any(String));
    expect(mockDb.tables.integration_agreement_documents).toHaveLength(1);
  });

  it('company B admin withdrawing company A\'s id via company B answers 404 and changes nothing', async () => {
    const a = await acceptAs(ADMIN_A, ORG_A);
    mockUser = ADMIN_B;
    const r = await call(withdrawHandler, 'POST', { companyId: ORG_B }, { consentRecordId: a.body!.consentRecordId });
    expect(r.statusCode).toBe(404);
    expect(mockDb.tables.consent_records[0].revoked_at).toBeNull();
  });
});

describe('history', () => {
  async function seedWithdrawnAndSuperseded() {
    const first = await acceptAs(ADMIN_A, ORG_A, { idempotencyKey: 'test-key-first' });
    mockUser = ADMIN_A;
    await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: first.body!.consentRecordId });
    const second = await acceptAs(ADMIN_A, ORG_A, { idempotencyKey: 'test-key-second' });
    // Make the order deterministic (same millisecond otherwise).
    mockDb.tables.consent_records.find((r) => r.id === first.body!.consentRecordId)!.granted_at = '2027-03-02T10:00:00.000Z';
    mockDb.tables.consent_records.find((r) => r.id === second.body!.consentRecordId)!.granted_at = '2027-03-03T10:00:00.000Z';
    return { first: first.body!.consentRecordId as string, second: second.body!.consentRecordId as string };
  }

  it('shows withdrawn and current entries; a new material version turns the current one into superseded', async () => {
    const { first, second } = await seedWithdrawnAndSuperseded();
    mockUser = ADMIN_A;
    let h = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect(h.statusCode).toBe(200);
    let byId = Object.fromEntries((h.body!.entries as Array<Record<string, unknown>>).map((e) => [e.consentRecordId, e]));
    expect(byId[first]).toMatchObject({ status: 'withdrawn', withdrawn: true });
    expect(byId[second]).toMatchObject({ status: 'current' });

    mockCat = buildCat(linkedin('v2', 'A materially different synthetic text.'));
    h = await call(historyHandler, 'GET', { companyId: ORG_A });
    byId = Object.fromEntries((h.body!.entries as Array<Record<string, unknown>>).map((e) => [e.consentRecordId, e]));
    expect(byId[second]).toMatchObject({ status: 'superseded', decisionState: 'superseded', version: 'v1' });
    expect(byId[first]).toMatchObject({ status: 'withdrawn' });
  });

  it('a Company Admin sees names; a non-admin member gets status-only fields (no names, ids or text)', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockUser = ADMIN_A;
    const admin = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect(admin.body!.audience).toBe('company_admin');
    const ae = (admin.body!.entries as Array<Record<string, unknown>>)[0];
    expect(ae).toMatchObject({ acceptedByName: 'Ada Admin', legalCompanyName: 'Synthetic Co Ltd', acceptedBy: ADMIN_A });
    expect(ae.documentId).toEqual(expect.any(String));

    mockUser = MEMBER_A;
    const member = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect(member.statusCode).toBe(200);
    expect(member.body!.audience).toBe('member');
    const me = (member.body!.entries as Array<Record<string, unknown>>)[0];
    expect(me.status).toBe('current');
    for (const k of ['acceptedByName', 'legalCompanyName', 'acceptedBy', 'documentId', 'authorityDeclaration', 'withdrawnBy', 'accepted_text', 'acceptedText']) {
      expect(me).not.toHaveProperty(k);
    }
    const raw = JSON.stringify(member.body);
    expect(raw).not.toContain('Ada Admin');
    expect(raw).not.toContain('Synthetic Co Ltd');
    expect(raw).not.toContain(ADMIN_A);
    expect(raw).not.toContain('Synthetic LinkedIn test text.');
  });

  it('tenant isolation: company B sees none of A\'s history and cannot read A\'s history', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockUser = ADMIN_B;
    const own = await call(historyHandler, 'GET', { companyId: ORG_B });
    expect(own.statusCode).toBe(200);
    expect(own.body!.entries).toEqual([]);
    const cross = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect(cross.statusCode).toBe(403);
    expect(cross.body).not.toHaveProperty('entries');
    // control: A's own admin does see the row
    mockUser = ADMIN_A;
    const a = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect((a.body!.entries as unknown[]).length).toBe(1);
  });

  it('an unreadable ledger is 503, never an empty history', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockDb.failTable = 'consent_records';
    mockUser = ADMIN_A;
    const h = await call(historyHandler, 'GET', { companyId: ORG_A });
    expect(h.statusCode).toBe(503);
    expect(h.body).not.toHaveProperty('entries');
  });
});

describe('document', () => {
  it('a Company Admin reads the stored text of THIS company\'s document; PDF null until a signer is registered', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    const docId = mockDb.tables.integration_agreement_documents[0].id as string;
    const r = await call(documentHandler, 'GET', { companyId: ORG_A, documentId: docId });
    expect(r.statusCode).toBe(200);
    const d = r.body!.document as Record<string, unknown>;
    expect(d.acceptedText).toContain('Synthetic LinkedIn test text.');
    expect(d.fingerprintVerified).toBe(true);
    expect(r.body!.pdf).toBeNull();
    expect(mockSigner).not.toHaveBeenCalled();
  });

  it('the registered signer is used for a rendered document (after the tenant + admin checks)', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    const doc = mockDb.tables.integration_agreement_documents[0];
    Object.assign(doc, { storage_bucket: 'integration-agreements', storage_path: 'p.pdf', document_sha256: 'a'.repeat(64), rendered_at: '2027-03-03T00:00:00.000Z' });
    mockSigner.mockResolvedValue({ url: 'https://signed.example/doc', expiresInSeconds: 60 });
    registerSignedDocumentUrlProvider(mockSigner);
    const r = await call(documentHandler, 'GET', { companyId: ORG_A, documentId: doc.id });
    expect(r.body!.pdf).toEqual({ url: 'https://signed.example/doc', expiresInSeconds: 60 });
    expect(mockSigner).toHaveBeenCalledWith(ORG_A, doc.id);
  });

  it('a foreign document id answers exactly like a missing one (404, same body), and the signer is never called', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    const docA = mockDb.tables.integration_agreement_documents[0].id as string;
    registerSignedDocumentUrlProvider(mockSigner);
    mockUser = ADMIN_B;
    const foreign = await call(documentHandler, 'GET', { companyId: ORG_B, documentId: docA });
    const missing = await call(documentHandler, 'GET', { companyId: ORG_B, documentId: '99999999-9999-4999-8999-999999999999' });
    expect(foreign.statusCode).toBe(404);
    expect(foreign).toEqual(missing);
    expect(JSON.stringify(foreign.body)).not.toContain('Synthetic');
    expect(mockSigner).not.toHaveBeenCalled();
    // control: the owner company reads the same id
    mockUser = ADMIN_A;
    const own = await call(documentHandler, 'GET', { companyId: ORG_A, documentId: docA });
    expect(own.statusCode).toBe(200);
  });

  it('a non-admin member cannot read a document (403), even of their own company', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    const docA = mockDb.tables.integration_agreement_documents[0].id as string;
    mockUser = MEMBER_A;
    const r = await call(documentHandler, 'GET', { companyId: ORG_A, documentId: docA });
    expect(r.statusCode).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('Synthetic LinkedIn test text.');
  });
});

describe('agreements (catalogue view)', () => {
  it('lists providers with decisions, the general decision, D-1 configuration pending and the viewer role', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockUser = MEMBER_A;
    const r = await call(agreementsHandler, 'GET', { companyId: ORG_A });
    expect(r.statusCode).toBe(200);
    const providers = r.body!.providers as Array<Record<string, any>>;
    expect(providers.find((p) => p.key === 'social:linkedin')!.decision).toMatchObject({ allowed: true, state: 'current' });
    // control: a provider with no agreement text fails closed
    expect(providers.find((p) => p.key === 'social:x')!.decision).toMatchObject({ allowed: false, state: 'agreement_unavailable' });
    expect(r.body!.onboardingPlatforms).toMatchObject({ selection: null, status: 'configuration_pending' });
    expect((r.body!.general as Record<string, any>).decision.state).toBe('required');
    expect(r.body!.viewer).toEqual({ isCompanyAdmin: false });
    expect(r.body!.acceptanceEnabled).toBe(true);
    const t = r.body!.authorityDeclaration as { prefix: string; suffix: string };
    expect(`${t.prefix}Synthetic Co Ltd${t.suffix}`).toBe(mockDb.tables.integration_agreement_documents[0].authority_declaration);
  });

  it('a DRAFT agreement is listed without its text or hash; CONTROL: the approved one shows its text', async () => {
    const hubspotDraft = { agreementId: 'provider-crm-hubspot', kind: 'provider', providerKey: 'crm:hubspot', version: 'd0', status: 'draft',
      publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'HubSpot draft', sections: [{ heading: 'D', body: 'Draft wording.' }], scopes: [] };
    mockCat = loadAgreementCatalogue(catalogueJson as never, [general, linkedin(), hubspotDraft] as never);
    mockUser = ADMIN_A;
    const r = await call(agreementsHandler, 'GET', { companyId: ORG_A });
    const providers = r.body!.providers as Array<Record<string, any>>;
    const ok = providers.find((p) => p.key === 'social:linkedin')!.agreement;
    expect(ok.status).toBe('approved');
    expect(ok.text).toContain('Synthetic LinkedIn test text.');
    const draft = providers.find((p) => p.key === 'crm:hubspot')!.agreement;
    expect(draft.status).toBe('draft');
    expect(draft.text).toBeNull();
    expect(draft.textSha256).toBeNull();
    expect(JSON.stringify(r.body)).not.toContain('Draft wording.');
  });

  it('company B sees its own (empty) decisions, never A\'s acceptance', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockUser = ADMIN_B;
    const r = await call(agreementsHandler, 'GET', { companyId: ORG_B });
    const providers = r.body!.providers as Array<Record<string, any>>;
    expect(providers.find((p) => p.key === 'social:linkedin')!.decision).toMatchObject({ allowed: false, state: 'required' });
  });
});
