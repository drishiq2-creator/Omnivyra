/**
 * Round 32 A2/A3 - Sales Navigator customer agreement on the EXISTING TPIG (catalogue, acceptance service, immutable
 * ledger, history, withdrawal). No competing agreement or consent system: the real /api/integration-governance/*
 * handlers and services run; only the database (FakeTpigDb), the session guard and the catalogue source are faked.
 *
 * The Sales Navigator agreement in this test is a clearly SYNTHETIC fixture (the repository has no approved text; the
 * PROPOSED text is for counsel and is not registered). Guarantees, each with a control:
 *   1. authorised acceptance (active Company Admin) records agreement id, version, content hash, company, user,
 *      authority, timestamp, provider + product, scope - and the decision becomes 'current';
 *   2. an unauthorised member is refused and nothing is recorded;
 *   3. a material version change supersedes: the decision is 'superseded', the history marks the old acceptance
 *      superseded, the old text is refused as stale, and only a new acceptance makes it current again;
 *   4. withdrawal invalidates (decision 'withdrawn', history 'withdrawn', the row and document are kept);
 *   5. a placeholder agreement is refused even if it is marked 'approved' (and its text is never served);
 *   6. acceptance never satisfies the Sales Navigator legal stop (composeSalesNavWithTpig).
 */
import { FakeTpigDb } from '../helpers/fakeTpigDb';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MEMBER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SN = 'salesnav:linkedin_sales_navigator';

const mockDb = new FakeTpigDb();
let mockUser = ADMIN_A;
let mockCat: unknown = null;

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => mockDb.table(t),
  ownedDbRpc: (fn: string, args: Record<string, unknown>) => mockDb.rpc(fn, args),
}));
jest.mock('../../services/capabilityCacheService', () => ({
  invalidateCapabilityAggregate: () => undefined, getCachedCapabilityAggregate: jest.fn(), clearCapabilityCache: () => undefined,
  getCapabilityCacheStats: () => ({}),
}));
jest.mock('../../services/userNotificationService', () => ({ createUserNotification: async () => undefined }));
jest.mock('../../security/TenantGuard', () => ({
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
import withdrawHandler from '../../../pages/api/integration-governance/withdraw';
import requestHandler from '../../../pages/api/integration-governance/request';
import historyHandler from '../../../pages/api/integration-governance/history';
import agreementsHandler from '../../../pages/api/integration-governance/agreements';
import {
  AGREEMENT_SOURCES, isPlaceholderAgreement, loadAgreementCatalogue, parseAgreement,
} from '../../services/tpig/agreementCatalogue';
import { decideFromRows, decideIntegrationAgreement } from '../../services/tpig/governanceService';
import { composeSalesNavWithTpig } from '../../services/tpig/salesNavTpigCondition';
import { registerSignedDocumentUrlProvider } from '../../services/tpig/documentUrlProvider';
import { __resetPostCommitHooksForTests } from '../../services/tpig/postCommitHooks';
import { salesNavProviderAgreementStatus } from '../../services/salesNav/readiness';

/** SYNTHETIC Sales Navigator agreement (test fixture only - not agreement wording). */
const snAgreement = (version = 'synthetic-sn-1', over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: SN, version, status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'Synthetic Sales Navigator test agreement',
  sections: [{ heading: 'Synthetic section', body: `Synthetic test terms for version ${version}.` }],
  scopes: ['page_transfer'], ...over,
});
const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'General test', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };
const buildCat = (sn: Record<string, unknown> = snAgreement()) => loadAgreementCatalogue(catalogueJson as never, [general, sn] as never);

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
let keyN = 0;
const acceptBody = (agreement: Record<string, unknown> = snAgreement(), over: Record<string, unknown> = {}) => {
  const a = parseAgreement(agreement as never);
  keyN += 1;
  return {
    kind: 'provider', providerKey: SN, shownVersion: a.version, shownTextSha256: a.textSha256,
    legalCompanyName: 'Synthetic Co Ltd', authorityConfirmed: true, acceptedByName: 'Ada Admin', timezone: 'Europe/London',
    requestedScopes: ['page_transfer'], idempotencyKey: `sn-test-key-${String(keyN).padStart(4, '0')}`, ...over,
  };
};
const acceptAs = (user: string, org: string, agreement?: Record<string, unknown>, over?: Record<string, unknown>) => {
  mockUser = user;
  return call(acceptHandler, 'POST', { companyId: org }, acceptBody(agreement, over));
};
const decide = () => decideIntegrationAgreement({ organizationId: ORG_A, providerKey: SN }, { catalogue: mockCat as never });
const snHistory = async (user = ADMIN_A) => {
  mockUser = user;
  const r = await call(historyHandler, 'GET', { companyId: ORG_A });
  return { status: r.statusCode, entries: ((r.body?.entries ?? []) as Array<Record<string, unknown>>).filter((e) => e.providerKey === SN) };
};

const ENV_KEY = 'TPIG_ACCEPTANCE_ENABLED';
const savedEnv = process.env[ENV_KEY];
beforeEach(() => {
  for (const k of Object.keys(mockDb.tables)) mockDb.tables[k] = [];
  mockDb.failTable = null;
  mockDb.calls = [];
  mockDb.tables.user_company_roles.push(
    { user_id: ADMIN_A, company_id: ORG_A, role: 'COMPANY_ADMIN', status: 'active' },
    { user_id: MEMBER_A, company_id: ORG_A, role: 'CONTENT_CREATOR', status: 'active' },
    { user_id: ADMIN_B, company_id: ORG_B, role: 'COMPANY_ADMIN', status: 'active' },
  );
  mockUser = ADMIN_A;
  mockCat = buildCat();
  registerSignedDocumentUrlProvider(null);
  __resetPostCommitHooksForTests();
  process.env[ENV_KEY] = 'true';
});
afterAll(() => { if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv; });

describe('1. authorised acceptance records the A3 evidence on the existing ledger', () => {
  it('CONTROL first: before any acceptance the decision is required (closed)', async () => {
    expect(await decide()).toMatchObject({ allowed: false, state: 'required' });
  });

  it('a Company Admin accepts: consent row + document carry every A3 field; decision current', async () => {
    const a = parseAgreement(snAgreement() as never);
    const r = await acceptAs(ADMIN_A, ORG_A);
    expect(r.statusCode).toBe(201);
    expect(mockDb.tables.consent_records).toHaveLength(1);
    expect(mockDb.tables.integration_agreement_documents).toHaveLength(1);
    const row = mockDb.tables.consent_records[0];
    const doc = mockDb.tables.integration_agreement_documents[0];
    expect(row).toMatchObject({ organization_id: ORG_A, platform: `tpig:${SN}`, consent_version: 'synthetic-sn-1' });
    expect(doc).toMatchObject({
      organization_id: ORG_A,                          // company
      accepted_by: ADMIN_A,                            // accepting user
      accepted_by_role: 'COMPANY_ADMIN',               // the user's authority
      agreement_id: 'provider-salesnav-linkedin_sales_navigator', agreement_version: 'synthetic-sn-1', // id + version
      text_sha256: a.textSha256, accepted_text: a.text, // content hash + exact text
      provider_key: SN,                                // provider + product
      legal_company_name: 'Synthetic Co Ltd', accepted_timezone: 'Europe/London',
    });
    expect(doc.accepted_scopes).toEqual(['page_transfer']); // scope
    expect(Number.isFinite(Date.parse(String(doc.accepted_at)))).toBe(true); // timestamp
    expect(String(doc.authority_declaration)).toContain('bind Synthetic Co Ltd');
    expect(await decide()).toMatchObject({ allowed: true, state: 'current', acceptedVersion: 'synthetic-sn-1' });
    const h = await snHistory();
    expect(h.entries).toHaveLength(1);
    expect(h.entries[0]).toMatchObject({ status: 'current', version: 'synthetic-sn-1', fingerprint: a.textSha256, acceptedByName: 'Ada Admin' });
  });

  it('6. acceptance never opens the Sales Navigator legal stop', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    const d = await decide();
    expect(d.allowed).toBe(true);
    expect(composeSalesNavWithTpig({ allowed: false, reason: 'legal_not_cleared' }, d)).toEqual({ allowed: false, reason: 'legal_not_cleared' });
    // CONTROL: the same decision with the provider gate open does compose to allowed
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, d).allowed).toBe(true);
  });
});

describe('2. only a user with company-level authority may accept', () => {
  it('a non-admin member is refused (403 not_company_admin); nothing recorded; decision stays required', async () => {
    const r = await acceptAs(MEMBER_A, ORG_A);
    expect(r.statusCode).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_company_admin' });
    expect(mockDb.tables.consent_records).toHaveLength(0);
    expect((await decide()).state).toBe('required');
  });
  it("another company's admin is refused by the tenant guard; nothing recorded", async () => {
    const r = await acceptAs(ADMIN_B, ORG_A);
    expect(r.statusCode).toBe(403);
    expect(mockDb.tables.consent_records).toHaveLength(0);
  });
  it('CONTROL: the same request from the Company Admin is accepted', async () => {
    expect((await acceptAs(ADMIN_A, ORG_A)).statusCode).toBe(201);
  });
});

describe('3. a version change requires re-acceptance (supersession)', () => {
  it('material v2: superseded, history marks v1 superseded, v1 text refused as stale, v2 acceptance is current', async () => {
    expect((await acceptAs(ADMIN_A, ORG_A)).statusCode).toBe(201);
    const v2 = snAgreement('synthetic-sn-2');
    mockCat = buildCat(v2);
    expect(await decide()).toMatchObject({ allowed: false, state: 'superseded', acceptedVersion: 'synthetic-sn-1', agreementVersion: 'synthetic-sn-2' });
    const h1 = await snHistory();
    expect(h1.entries.map((e) => [e.version, e.status])).toEqual([['synthetic-sn-1', 'superseded']]);

    const stale = await acceptAs(ADMIN_A, ORG_A, snAgreement());       // echoes the v1 text the admin saw earlier
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale_text' });

    await new Promise((res) => setTimeout(res, 5));               // distinct granted_at (see section 4)
    const again = await acceptAs(ADMIN_A, ORG_A, v2);
    expect(again.statusCode).toBe(201);
    expect(await decide()).toMatchObject({ allowed: true, state: 'current', acceptedVersion: 'synthetic-sn-2' });
    const h2 = await snHistory();
    expect(h2.entries.map((e) => [e.version, e.status])).toEqual([['synthetic-sn-2', 'current'], ['synthetic-sn-1', 'superseded']]);
  });
  it('CONTROL: an IMMATERIAL v2 keeps the v1 acceptance current', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockCat = buildCat(snAgreement('synthetic-sn-2', { material: false }));
    expect(await decide()).toMatchObject({ allowed: true, state: 'current_immaterial_update' });
  });
  it('wording changed under the SAME version is not current', async () => {
    await acceptAs(ADMIN_A, ORG_A);
    mockCat = buildCat(snAgreement('synthetic-sn-1', { sections: [{ heading: 'Synthetic section', body: 'Different synthetic words.' }] }));
    expect(await decide()).toMatchObject({ allowed: false, state: 'text_changed' });
  });
});

describe('4. withdrawal invalidates (and keeps the evidence)', () => {
  it('withdrawn: decision closed, history withdrawn, rows kept', async () => {
    const r = await acceptAs(ADMIN_A, ORG_A);
    expect((await decide()).allowed).toBe(true);                     // CONTROL: open before the withdrawal
    mockUser = ADMIN_A;
    const w = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: r.body!.consentRecordId });
    expect(w.statusCode).toBe(200);
    expect(await decide()).toMatchObject({ allowed: false, state: 'withdrawn' });
    const h = await snHistory();
    expect(h.entries[0]).toMatchObject({ status: 'withdrawn', withdrawn: true });
    expect(mockDb.tables.consent_records).toHaveLength(1);
    expect(mockDb.tables.integration_agreement_documents).toHaveLength(1);
  });
  it('a member cannot withdraw (403) and the acceptance stays current', async () => {
    const r = await acceptAs(ADMIN_A, ORG_A);
    mockUser = MEMBER_A;
    const w = await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: r.body!.consentRecordId });
    expect(w.statusCode).toBe(403);
    expect((await decide()).state).toBe('current');
  });
  it('after a withdrawal a new acceptance is needed and works', async () => {
    const r = await acceptAs(ADMIN_A, ORG_A);
    mockUser = ADMIN_A;
    await call(withdrawHandler, 'POST', { companyId: ORG_A }, { consentRecordId: r.body!.consentRecordId });
    // the fake ledger stamps granted_at in milliseconds; Postgres orders two transactions apart, so do the same here
    await new Promise((res) => setTimeout(res, 5));
    expect((await acceptAs(ADMIN_A, ORG_A)).statusCode).toBe(201);
    expect((await decide()).state).toBe('current');
  });
});

describe('5. a placeholder agreement is never a valid instrument', () => {
  const PLACEHOLDERS: Array<[string, Record<string, unknown>]> = [
    ['[DRAFT FIXTURE] marker', { sections: [{ heading: '[DRAFT FIXTURE] Placeholder', body: 'It states no terms.' }] }],
    ['PLACEHOLDER word in body', { sections: [{ heading: 'Terms', body: 'PLACEHOLDER text to be replaced.' }] }],
    ['pending counsel marker', { sections: [{ heading: 'Terms', body: 'Wording PENDING COUNSEL review.' }] }],
    ['not counsel-approved header', { title: 'DRAFT, NOT COUNSEL-APPROVED Sales Navigator agreement' }],
    ['TODO in a section', { sections: [{ heading: 'Terms', body: 'TODO: write the terms.' }] }],
    ['lorem ipsum', { sections: [{ heading: 'Terms', body: 'Lorem ipsum dolor sit amet.' }] }],
  ];
  it.each(PLACEHOLDERS)('%s, even marked approved: refused (409 agreement_placeholder), never decided allowed, text withheld', async (_n, over) => {
    const ph = snAgreement('synthetic-sn-1', over);
    mockCat = buildCat(ph);
    expect(isPlaceholderAgreement(parseAgreement(ph as never))).toBe(true);
    const r = await acceptAs(ADMIN_A, ORG_A, ph);
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ code: 'agreement_placeholder' });
    expect(mockDb.tables.consent_records).toHaveLength(0);
    expect((await decide()).allowed).toBe(false);
    expect(salesNavProviderAgreementStatus()).toBe('draft');           // the SN readiness never reports it approved
    mockUser = ADMIN_A;
    const view = await call(agreementsHandler, 'GET', { companyId: ORG_A });
    const p = (view.body!.providers as Array<Record<string, any>>).find((x) => x.key === SN)!;
    expect(p.agreement).toMatchObject({ placeholder: true, text: null, textSha256: null });
  });
  it('a placeholder that somehow has a ledger acceptance is still never allowed', async () => {
    await acceptAs(ADMIN_A, ORG_A);                                    // accepted under the real synthetic text
    mockCat = buildCat(snAgreement('synthetic-sn-1', { sections: [{ heading: 'Terms', body: 'PLACEHOLDER' }] }));
    expect((await decide()).allowed).toBe(false);
  });
  it('governance: a placeholder with an otherwise MATCHING approved acceptance row is still draft_agreement', () => {
    const row = (a: ReturnType<typeof parseAgreement>) => ({
      id: '44444444-4444-4444-8444-444444444444', consent_version: a.version, granted_by: ADMIN_A, granted_at: '2027-03-02T10:00:00.000Z',
      revoked_at: null, scope_snapshot: ['page_transfer'],
      metadata: { agreement_status: 'approved', agreement_id: a.agreementId, text_sha256: a.textSha256 },
    });
    const ph = parseAgreement(snAgreement('synthetic-sn-1', { sections: [{ heading: 'Terms', body: 'PLACEHOLDER' }] }) as never);
    expect(decideFromRows({ agreement: ph, providerKey: SN, rows: [row(ph)], now: new Date() })).toMatchObject({ allowed: false, state: 'draft_agreement' });
    // CONTROL: the same row shape for a real (synthetic) text is current
    const ok = parseAgreement(snAgreement() as never);
    expect(decideFromRows({ agreement: ok, providerKey: SN, rows: [row(ok)], now: new Date() })).toMatchObject({ allowed: true, state: 'current' });
  });
  it('request: a member cannot route a placeholder agreement to the admins (409); CONTROL: a real text can be requested', async () => {
    mockCat = buildCat(snAgreement('synthetic-sn-1', { sections: [{ heading: 'Terms', body: 'TBD' }] }));
    mockUser = MEMBER_A;
    const r = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: SN });
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ code: 'agreement_not_approved' });
    expect(mockDb.tables.integration_agreement_requests).toHaveLength(0);
    mockCat = buildCat();
    const ok = await call(requestHandler, 'POST', { companyId: ORG_A }, { providerKey: SN });
    expect(ok.statusCode).toBe(201);
  });
  it('CONTROL: synthetic, non-placeholder text is not flagged and is accepted', async () => {
    expect(isPlaceholderAgreement(parseAgreement(snAgreement() as never))).toBe(false);
    expect(salesNavProviderAgreementStatus()).toBe('approved');
    expect((await acceptAs(ADMIN_A, ORG_A)).statusCode).toBe(201);
  });
  it("the repository's Sales Navigator file is a draft placeholder: refused, reported as draft, not approved", async () => {
    const repo = AGREEMENT_SOURCES.find((s) => s.agreementId === 'provider-salesnav-linkedin_sales_navigator')!;
    const parsed = parseAgreement(repo as never);
    expect(parsed.status).toBe('draft');
    expect(isPlaceholderAgreement(parsed)).toBe(true);
    mockCat = loadAgreementCatalogue();
    const r = await acceptAs(ADMIN_A, ORG_A, repo as never);
    expect(r.statusCode).toBe(409);
    expect(['agreement_not_approved', 'agreement_placeholder']).toContain((r.body as Record<string, unknown>).code);
    expect(salesNavProviderAgreementStatus()).not.toBe('approved');
  });
});
