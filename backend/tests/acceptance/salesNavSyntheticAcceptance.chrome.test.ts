/**
 * SN-SYNTHETIC-ACCEPTANCE, part 1 of 3: the Sales Navigator onboarding-to-ingestion workflow end to end through the
 * CHROME EXTENSION engine, with synthetic data only. Run it with scripts/salesnav/run-synthetic-acceptance.sh (it builds
 * the throwaway PostgreSQL 17 database this suite needs and writes the owner's report).
 *
 *   1. onboarding: a synthetic company, a Company Admin and a user; the nine-step checklist at each stage, read through
 *      the SAME client functions and route handlers the UI uses (loadSetupState -> GET /api/salesnav/setup,
 *      loadGovernance -> GET /api/integration-governance/agreements);
 *   2. agreement: a TEST-ONLY agreement version accepted through the real TPIG accept route + acceptance service; the
 *      ledger row; a placeholder text refused;
 *   3. account association + eligibility: the extension-bound member (POST /api/salesnav/bind), Super Admin seat
 *      evidence and a company entitlement through Agent C's real service with a SERVER-RESOLVED actor, the central
 *      policy 150 / 200, today's allowance from the database (POST /api/salesnav/status); a free account and an
 *      unentitled company get 0;
 *   4. the owner's reference URL through POST /api/salesnav/extractions and the allow-list; a disallowed parameter 422;
 *   5. the extension contract: lease -> /next -> THE reader on synthetic pages -> /pages, 42 leads on 2 pages;
 *   6. PI results: counts, dedupe, re-submission, attribution, fields, locations, the 150 cap.
 * Synthetic success here is NOT live extraction. Nothing contacts LinkedIn or any network.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, import/first */
import { FakeTpigDb } from '../helpers/fakeTpigDb';

const mockTpig = new FakeTpigDb();
const mockActor = { user: '' };
let mockCat: unknown = null;
const mockApi: { route: (url: string, init?: any) => Promise<{ status: number; body: unknown }> } = { route: async () => ({ status: 500, body: null }) };

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../db/writeOwner', () => ({
  // TRIPWIRE: a Sales Navigator call that forgot its injected store would land here - refuse, never an in-memory table
  ownedDbTable: (t: string) => { if (/^salesnav_/.test(t)) throw new Error(`harness tripwire: ${t} via the default client`); return mockTpig.table(t); },
  ownedDbRpc: (fn: string, args: Record<string, unknown>) => { if (/^salesnav_/.test(fn)) throw new Error(`harness tripwire: ${fn}`); return mockTpig.rpc(fn, args); },
}));
jest.mock('../../services/capabilityCacheService', () => ({
  invalidateCapabilityAggregate: () => undefined, getCachedCapabilityAggregate: jest.fn(), clearCapabilityCache: () => undefined, getCapabilityCacheStats: () => ({}),
}));
jest.mock('../../services/userNotificationService', () => ({ createUserNotification: async () => undefined }));
jest.mock('../../security/TenantGuard', () => ({
  requireTenantAccess: async (_req: unknown, res: any, companyId: unknown) => {
    const member = mockTpig.tables.user_company_roles.some((r) => r.user_id === mockActor.user && r.company_id === companyId && r.status === 'active');
    if (!member) { res.status(403).json({ error: 'Tenant access denied', code: 'NOT_A_MEMBER' }); return null; }
    return { userId: mockActor.user, supabaseUid: 'sb', organizationId: companyId, role: null, bypass: false, isPlatformSuperAdmin: false };
  },
}));
jest.mock('../../services/tpig/agreementCatalogue', () => ({ ...jest.requireActual('../../services/tpig/agreementCatalogue'), getAgreementCatalogue: () => mockCat }));
jest.mock('@/lib/apiFetch', () => ({
  apiFetch: async (url: string, init?: any) => {
    const r = await mockApi.route(url, init);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  },
}));
jest.mock('../../../lib/security/safeFetch', () => ({ safeFetch: jest.fn(async (u: string) => { throw new Error(`harness: unexpected egress ${u}`); }) }));

import type { Client } from 'pg';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import acceptHandler from '../../../pages/api/integration-governance/accept';
import agreementsHandler from '../../../pages/api/integration-governance/agreements';
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import { decideIntegrationAgreement } from '../../services/tpig/governanceService';
import { registerSignedDocumentUrlProvider } from '../../services/tpig/documentUrlProvider';
import { __resetPostCommitHooksForTests } from '../../services/tpig/postCommitHooks';
import { ackHandler, setupHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import {
  bindHandler, leaseHandler, nextHandler, openRunHandler, pagesHandler, statusHandler, type SalesNavExtensionDeps,
} from '../../apiHandlers/salesNav/extensionRoutes';
import { extensionSessionsPresence, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { checkAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { resolveAllowanceActor } from '../../services/salesNav/allowanceActor';
import {
  currentPolicyMax, readCompanyEntitlement, readMemberSubscriptionEligibility, recordSeatEvidence, setCentralPolicy, setCompanyAllowance,
} from '../../services/salesNav/allowancePolicy';
import { SALESNAV_ELIGIBILITY_MECHANISM, SALESNAV_SOURCE, salesNavSourceType } from '../../services/salesNav/contract';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { normalizeSalesNavLocation } from '../../services/salesNav/location';
import { SALESNAV_RESTRICTION_ACK } from '../../services/salesNav/restrictionAck';
import { salesNavRouteGate } from '../../services/salesNav/gate';
import { accountKeyFor, allocationHandler } from '../../apiHandlers/salesNav/allocationRoutes';
import { loadGovernance, loadSetupState } from '../../../components/prospects/salesnav/onboarding/onboardingClient';
import { buildOnboardingSteps, submissionEnabled } from '../../../components/prospects/salesnav/onboarding/onboardingSteps';
import {
  buildWorld, call, capPages, describePg, DISALLOWED_URL, DISTINCT_LEADS, evidence, flush, idsFor, IN_RUN_DUPLICATES, LEGAL_TEST_ENV,
  openPg, PAGE_PLAN, READER_REFUSED_ROWS, readWithReader, REFERENCE_URL, SAMPLE_LOCATIONS, scenarioPages, seedCompanies, syntheticLeads,
  TPIG_TEST_ENV, urnOf, type World, pick, fieldTable, sampleOf,
} from './salesNavSyntheticAcceptance.harness';

const ids = idsFor('1');
const SN = 'salesnav:linkedin_sales_navigator';
const ev = evidence('chrome');

/** A TEST-ONLY agreement version, registered in the catalogue of THIS process only (never the repository). */
const snAgreement = (version: string, over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: SN, version, status: 'approved',
  publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'Synthetic acceptance-test Sales Navigator agreement (TEST ONLY)',
  sections: [{ heading: 'Synthetic section', body: `Synthetic acceptance-test terms, version ${version}. Not agreement wording.` }],
  scopes: ['page_transfer'], ...over,
});
const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-synthetic-1', status: 'approved',
  publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'General (synthetic)', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };
const buildCat = (sn: Record<string, unknown>) => loadAgreementCatalogue(catalogueJson as never, [general, sn] as never);
const AGREEMENT_VERSION = 'synthetic-acceptance-sn-1';

let pg: Client;
let w: World;
const sessionOf = (userId: string, orgId: string) => ({ userId, orgId, expiresAt: 9e12, hmacNonce: `n-${userId.slice(-4)}`, product: 'salesnav' });
const savedTpigEnv = process.env.TPIG_ACCEPTANCE_ENABLED;

function requireTenant() {
  return (async (_req: any, res: any, companyId: any) => {
    const member = mockTpig.tables.user_company_roles.some((r) => r.user_id === mockActor.user && r.company_id === companyId && r.status === 'active');
    if (!member) { res.status(403).json({ error: 'Tenant access denied' }); return null; }
    return { userId: mockActor.user } as any;
  }) as any;
}
function uiDeps(): SalesNavUiDeps {
  return {
    requireTenant: requireTenant(), gate: w.gate, legalCleared: w.legalCleared, store: w.store,
    // SN B1: /ack is Company Admin only - the session actor's role from the FakeTpigDb roles (the rbac read's double)
    userCompanyRole: async (_req, companyId) => ({
      role: (mockTpig.tables.user_company_roles.find((r) => r.user_id === mockActor.user && r.company_id === companyId && r.status === 'active')?.role ?? null) as never,
      userId: mockActor.user,
    }),
    // P2 commit 2: POST /ack is retired (410) and records nothing - no recordAck double any more
    readiness: { env: { ...LEGAL_TEST_ENV, ...TPIG_TEST_ENV }, rpaLoginDisabled: true },
    eligibility: {
      // integration: no subscription / authorised-list DI - the read's production default port (C's seat evidence)
      membership: w.membership, env: LEGAL_TEST_ENV,
      gate: w.gate, agreement: w.agreement, oauth: async () => 'not_connected' as const,
      revocation: { strongestWatermark: async () => null, userRevokedAfter: async () => null } as any,
    },
  };
}
function extDeps(userId: string, orgId = ids.ORG): SalesNavExtensionDeps {
  return {
    auth: async () => ({ session: sessionOf(userId, orgId) }), gate: w.gate, governance: w.governance, legalCleared: w.legalCleared,
    store: w.store, screen: w.pi.screen as any, ingest: w.pi.ingest as any, secretFor: () => 'test-only-secret',
    // SN B1: /bind needs a Company Admin or a live account invitation. The role is the production read (getUserRole
    // over the FakeTpigDb roles). SN B3: an invited member's bind REDEEMS the invitation (080). Stand-in here: the
    // account owner holds one, and the redeem is performed by the store's own extension bind (the same 073 rules the
    // RPC applies: one owning company per member, one member per user and transport) - the throwaway schema's harness
    // RPC serves salesnav_* functions only and the member roles live in the FakeTpigDb, so the real 080 redeem (with its
    // membership check) is proven by the 080 replay and the bind-role unit suite, not here.
    // (G Q6 INFO) the stand-in answers the STORE's bind reasons (e.g. store_unreadable, no_user), which are not all
    // 080 redeem codes; only the success path ('redeemed') is exercised by this suite.
    accountInvitation: async () => 'synthetic-invitation',
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn !== 'redeem_salesnav_account_invitation') return { data: null, error: { code: 'PGRST202' }, status: 404 };
      const out = await bindSalesNavMember({ organizationId: String(args.p_organization_id), initiatedBy: String(args.p_user_id) } as never,
        'extension', String(args.p_member_id), w.store);
      return { data: 'reason' in out ? out.reason : 'redeemed', error: null, status: 200 };
    },
  };
}
function engineDeps(): EngineSelectionDeps {
  return {
    gate: w.gate, governance: w.governance, store: w.store, rpaLoginDisabled: true,
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) } as any,
    presence: extensionSessionsPresence(w.store.table),
  };
}
async function submit(userId: string, url: string) {
  mockActor.user = userId;
  const c = call({ url }, { companyId: ids.ORG });
  await submitExtractionHandler(c.req, c.res, { requireTenant: requireTenant(), legalCleared: w.legalCleared, engine: engineDeps(), emit: async () => undefined });
  return { status: c.res._status as number, body: c.res._json as any };
}
async function extCall(handler: (req: any, res: any, d: SalesNavExtensionDeps) => Promise<unknown>, userId: string, body: unknown, query: Record<string, string> = {}, orgId = ids.ORG) {
  const c = call(body, query);
  await handler(c.req, c.res, extDeps(userId, orgId));
  return { status: c.res._status as number, body: c.res._json as any };
}
/**
 * CT 2026-12-12 (acceptance run on de2a75cf5): a bind answer is asserted WITH its body, so a failure shows the code the
 * route sent - never only "409".
 */
function expectAnswer(r: { status: number; body: unknown }, status: number, code?: string) {
  expect({ status: r.status, body: r.body }).toMatchObject(code ? { status, body: { error: code } } : { status });
}
async function allowance(userId: string, orgId = ids.ORG) {
  const s = await extCall(statusHandler, userId, {}, {}, orgId);
  return { cap: s.body?.cap, remaining_today: s.body?.remaining_today, member_remaining_today: s.body?.member_remaining_today, company_cap: s.body?.company_cap, allowance_refusal: s.body?.allowance_refusal ?? null };
}
async function runRow(runId: string) {
  const r = await pg.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [runId]);
  return r.rows[0];
}

/** The extension's tick loop: claim; then /next -> THE reader on the commanded synthetic page -> /pages, until stop. */
async function drive(userId: string, runId: string, member: string, pages: Map<string, string>) {
  const instance = `inst-acc-${userId.slice(-4)}-${runId.slice(0, 6)}`;
  const claim = await extCall(leaseHandler, userId, { action: 'claim', leaseInstance: instance }, { id: runId });
  const gen = claim.body?.leaseGeneration;
  const pageBodies: any[] = [];
  let readerSkipped = 0;
  let readerLeads = 0;
  let last: any = null;
  for (let i = 0; i < 12; i += 1) {
    const n = await extCall(nextHandler, userId, { attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: urnOf(member), leaseGeneration: gen, leaseInstance: instance }, { id: runId });
    last = n.body;
    if (n.body?.command !== 'read') break;
    const env = n.body.envelope;
    const r = readWithReader(pages, env, urnOf(member));
    readerSkipped += Number(r.skipped ?? 0);
    readerLeads += Array.isArray(r.leads) ? r.leads.length : 0;
    const p = await extCall(pagesHandler, userId, {
      pageIndex: env.page_index, finalUrl: new URL(env.page_url).href, outcome: 'ok', hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
      listTotal: null, leads: r.leads, reader_version: r.reader_version, attestedMemberId: urnOf(member), leaseGeneration: gen, leaseInstance: instance,
    }, { id: runId });
    pageBodies.push({ status: p.status, ...p.body, run: undefined });
    last = p.body;
    if (p.status !== 200) break;
  }
  return { claim, pageBodies, readerSkipped, readerLeads, last };
}

async function checklist(label: string) {
  mockActor.user = ids.USER;
  const setup = await loadSetupState(ids.ORG);
  const gov = await loadGovernance(ids.ORG);
  const account = setup.state === 'ok' ? (setup.setup as any).eligibility?.accountReadiness : undefined;
  const extension = paired ? { detected: true, readable: true, version: '1.0.3-synthetic', runtimeId: 'synthetic-runtime', auth: { isAuthenticated: true, orgId: ids.ORG, userId: ids.USER }, signedOut: null } : { detected: false };
  const steps = buildOnboardingSteps({ companyId: ids.ORG, extension: extension as any, setup, governance: gov.state, account, isCompanyAdmin: false });
  const snap = { label, setupAllowance: setup.state === 'ok' ? (setup.setup as any).eligibility?.allowance ?? null : setup.state, steps: steps.map((s) => ({ n: s.number, id: s.id, title: s.title, status: s.status })), submissionEnabled: submissionEnabled(steps) };
  ((ev.data.checklist as any[]) ??= []).push(snap);
  return snap;
}
let paired = false;
const statusOf = (snap: { steps: Array<{ id: string; status: string }> }, id: string) => snap.steps.find((s) => s.id === id)?.status;

describePg('SN synthetic acceptance - CHROME EXTENSION engine (synthetic data, no live extraction)', () => {
  beforeAll(async () => {
    process.env.TPIG_ACCEPTANCE_ENABLED = 'true';                      // the TPIG routes' opt-in (not the SN legal stop)
    registerSignedDocumentUrlProvider(null);
    __resetPostCommitHooksForTests();
    pg = await openPg();
    await seedCompanies(pg, [[ids.ORG, 'Synthetic Acceptance Co (chrome)'], [ids.ORG_NOENT, 'Synthetic Unentitled Co (chrome)']]);
    mockTpig.tables.user_company_roles.push(
      { user_id: ids.ADMIN, company_id: ids.ORG, role: 'COMPANY_ADMIN', status: 'active' },
      { user_id: ids.USER, company_id: ids.ORG, role: 'CONTENT_CREATOR', status: 'active' },
      { user_id: ids.USER_FREE, company_id: ids.ORG, role: 'CONTENT_CREATOR', status: 'active' },
      { user_id: ids.USER_CAP, company_id: ids.ORG, role: 'CONTENT_CREATOR', status: 'active' },
      { user_id: ids.USER_NOENT, company_id: ids.ORG_NOENT, role: 'COMPANY_ADMIN', status: 'active' },
    );
    mockCat = buildCat(snAgreement(AGREEMENT_VERSION));
    w = buildWorld(pg, mockTpig);
    mockApi.route = async (url, init) => {
      const u = new URL(url, 'http://harness.local');
      const query = Object.fromEntries(u.searchParams.entries());
      const c = call(init?.body ? JSON.parse(init.body) : undefined, query, init?.method ?? 'GET');
      if (u.pathname === '/api/salesnav/setup') await setupHandler(c.req, c.res, uiDeps());
      else if (u.pathname === '/api/integration-governance/agreements') await (agreementsHandler as any)(c.req, c.res);
      else c.res.status(404).json({ error: 'harness: no such route' });
      return { status: c.res._status, body: c.res._json };
    };
  });
  afterAll(async () => {
    ev.write();
    if (savedTpigEnv === undefined) delete process.env.TPIG_ACCEPTANCE_ENABLED; else process.env.TPIG_ACCEPTANCE_ENABLED = savedTpigEnv;
    if (pg) await pg.end();
  });

  it('0. the legal switches were never read from or written to process.env', () => {
    ev.check('0 Safety', 'SALESNAV_EXTENSION_LEGAL_CLEARED in process.env', undefined, process.env.SALESNAV_EXTENSION_LEGAL_CLEARED);
    ev.check('0 Safety', 'SALESNAV_RPA_LEGAL_CLEARED in process.env', undefined, process.env.SALESNAV_RPA_LEGAL_CLEARED);
  });

  it('1a. onboarding, start: company + admin + user exist, nothing else done -> submission OFF', async () => {
    const s = await checklist('A. Company, Company Admin and user created; nothing else done');
    ev.check('1 Onboarding', 'start: extension step', 'action_needed', statusOf(s, 'extension'));
    ev.check('1 Onboarding', 'start: agreement accepted step is not complete', true, statusOf(s, 'agreement_accepted') !== 'complete');
    ev.check('1 Onboarding', 'start: saved-list submission enabled', false, s.submissionEnabled);
    // G C-2 (P2c3): the harness gate is CLOSED before any acceptance - the approved TEST-ONLY agreement is in the catalogue,
    // the legal switch and flags are open, nobody has accepted: step 4 decides 'required' (mutant M6 must die HERE)
    ev.check('3 Eligibility', 'server gate BEFORE acceptance',
      { allowed: false, reason: 'tpig_agreement:required' }, await w.gate({ organizationId: ids.ORG, initiatedBy: ids.USER } as any, 'extension'));
  });

  it('2. agreement: placeholder refused; TEST-ONLY version accepted through the real TPIG route; the ledger row', async () => {
    // a placeholder text, even marked approved, is refused (A's guard)
    const ph = snAgreement('synthetic-acceptance-placeholder', { sections: [{ heading: 'Terms', body: 'Fees: [[OMNIVYRA-PLACEHOLDER]]' }] });
    mockCat = buildCat(ph);
    mockActor.user = ids.ADMIN;
    const phParsed = parseAgreement(ph as never);
    const refused = call({
      kind: 'provider', providerKey: SN, shownVersion: phParsed.version, shownTextSha256: phParsed.textSha256, legalCompanyName: 'Synthetic Acceptance Co Ltd',
      authorityConfirmed: true, acceptedByName: 'Synthetic Admin', timezone: 'Europe/London', requestedScopes: ['page_transfer'], idempotencyKey: 'sn-acc-placeholder-0001',
    }, { companyId: ids.ORG });
    await (acceptHandler as any)(refused.req, refused.res);
    ev.check('2 Agreement', 'placeholder agreement acceptance -> HTTP status', 409, refused.res._status);
    ev.check('2 Agreement', 'placeholder agreement acceptance -> refusal code', 'agreement_placeholder', refused.res._json?.code);
    ev.check('2 Agreement', 'ledger rows after the placeholder attempt', 0, mockTpig.tables.consent_records.filter((r) => r.platform === `tpig:${SN}`).length);

    // the TEST-ONLY version: a member cannot accept; the Company Admin can
    mockCat = buildCat(snAgreement(AGREEMENT_VERSION));
    const a = parseAgreement(snAgreement(AGREEMENT_VERSION) as never);
    const body = (key: string) => ({
      kind: 'provider', providerKey: SN, shownVersion: a.version, shownTextSha256: a.textSha256, legalCompanyName: 'Synthetic Acceptance Co Ltd',
      authorityConfirmed: true, acceptedByName: 'Synthetic Admin', timezone: 'Europe/London', requestedScopes: ['page_transfer'], idempotencyKey: key,
    });
    mockActor.user = ids.USER;
    const byMember = call(body('sn-acc-member-0001'), { companyId: ids.ORG });
    await (acceptHandler as any)(byMember.req, byMember.res);
    ev.check('2 Agreement', 'a non-admin user accepting -> HTTP status', 403, byMember.res._status);
    mockActor.user = ids.ADMIN;
    const ok = call(body('sn-acc-admin-0001'), { companyId: ids.ORG });
    await (acceptHandler as any)(ok.req, ok.res);
    ev.check('2 Agreement', 'Company Admin accepting the TEST-ONLY version -> HTTP status', 201, ok.res._status);
    const row = mockTpig.tables.consent_records.find((r) => r.platform === `tpig:${SN}`) as any;
    const doc = mockTpig.tables.integration_agreement_documents[0] as any;
    const ledger = {
      consent_record_id: row?.id, company: row?.organization_id, platform: row?.platform, version: row?.consent_version, granted_by: row?.granted_by,
      granted_at: row?.granted_at, metadata_text_sha256: row?.metadata?.text_sha256,
      document: { agreement_id: doc?.agreement_id, agreement_version: doc?.agreement_version, text_sha256: doc?.text_sha256, accepted_by: doc?.accepted_by,
        accepted_by_role: doc?.accepted_by_role, accepted_by_name: doc?.accepted_by_name, accepted_scopes: doc?.accepted_scopes, legal_company_name: doc?.legal_company_name },
    };
    ev.put('ledger', ledger);
    ev.check('2 Agreement', 'ledger: version', AGREEMENT_VERSION, ledger.version);
    ev.check('2 Agreement', 'ledger: text hash = the hash of the text shown', a.textSha256, ledger.document.text_sha256);
    ev.check('2 Agreement', 'ledger: actor (accepted_by) = the Company Admin', ids.ADMIN, ledger.document.accepted_by);
    ev.check('2 Agreement', 'ledger: actor role', 'COMPANY_ADMIN', ledger.document.accepted_by_role);
    const d = await decideIntegrationAgreement({ organizationId: ids.ORG, providerKey: SN });
    ev.check('2 Agreement', 'TPIG decision after acceptance', { allowed: true, state: 'current', acceptedVersion: AGREEMENT_VERSION },
      { allowed: d.allowed, state: d.state, acceptedVersion: (d as any).acceptedVersion });
    const s = await checklist('B. TEST-ONLY agreement accepted by the Company Admin');
    // P2 (CT D1): the SN agreement is the one acceptance - no LinkedIn notice acknowledgement follows it any more
    ev.check('1 Onboarding', 'after acceptance: agreement step complete (the SN agreement is the one acceptance)', 'complete', statusOf(s, 'agreement_accepted'));
    ev.check('1 Onboarding', 'after acceptance: submission still OFF (account not ready)', false, s.submissionEnabled);
  });

  it('3. account association, Super Admin seat evidence, entitlement, policy 150/200, allowances (eligible 150, free 0, unentitled 0)', async () => {
    // the user's extension binds the member it attests (POST /api/salesnav/bind) and acknowledges the notice (POST /ack)
    paired = true;
    const bound = await extCall(bindHandler, ids.USER, { memberId: urnOf(ids.M_EXT) });
    ev.check('3 Eligibility', 'extension binds the attested member (POST /api/salesnav/bind)', 200, bound.status);
    expectAnswer(bound, 200);
    // SN switch-on P2 commit 2 (CT D1): POST /ack is RETIRED - 410 for the member AND the Company Admin; nothing recorded
    const ledgerBefore = mockTpig.tables.consent_records.length;
    mockActor.user = ids.USER;
    const memberAck = call({ transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 }, { companyId: ids.ORG });
    await ackHandler(memberAck.req, memberAck.res, uiDeps());
    ev.check('3 Eligibility', 'POST /api/salesnav/ack by a member: retired (410 ACK_REPLACED_BY_AGREEMENT)',
      { status: 410, body: { error: 'ACK_REPLACED_BY_AGREEMENT' } }, { status: memberAck.res._status, body: memberAck.res._json });
    mockActor.user = ids.ADMIN;
    const adminAck = call({ transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 }, { companyId: ids.ORG });
    await ackHandler(adminAck.req, adminAck.res, uiDeps());
    mockActor.user = ids.USER;
    ev.put('ackResponse', { status: adminAck.res._status, body: adminAck.res._json });
    ev.check('3 Eligibility', 'POST /api/salesnav/ack by the Company Admin: retired (410 ACK_REPLACED_BY_AGREEMENT)',
      { status: 410, body: { error: 'ACK_REPLACED_BY_AGREEMENT' } }, { status: adminAck.res._status, body: adminAck.res._json });
    ev.check('3 Eligibility', 'the retired /ack recorded nothing in the consent ledger', ledgerBefore, mockTpig.tables.consent_records.length);
    // CT SAFETY ruling (MIGRATED, P2): the REPOSITORY's SN agreement text can never open Sales Navigator, even with the
    // legal switch open in the test env - the REAL repository catalogue (not this suite's TEST-ONLY one) -> notice_not_final,
    // and the acceptance is never even decided
    const repoCatalogue = jest.requireActual('../../services/tpig/agreementCatalogue').getAgreementCatalogue();
    const decideSpy = jest.fn(decideIntegrationAgreement);
    ev.check('3 Eligibility', 'server gate with the REPOSITORY SN agreement (a draft; legal open in the TEST env)',
      { allowed: false, reason: 'notice_not_final' },
      await salesNavRouteGate({ organizationId: ids.ORG, initiatedBy: ids.USER } as any, 'extension', { env: LEGAL_TEST_ENV, evaluate: w.flagsOn, catalogue: repoCatalogue, decide: decideSpy as any }));
    ev.check('3 Eligibility', 'with the repository SN agreement the acceptance is never decided', 0, decideSpy.mock.calls.length);
    // G S1: an APPROVED status on a PLACEHOLDER text is still refused (and still not decided)
    const placeholderCat = buildCat(snAgreement(AGREEMENT_VERSION, { sections: [{ heading: 'Terms', body: 'Fees: [[OMNIVYRA-PLACEHOLDER]]' }] }));
    ev.check('3 Eligibility', 'TEST-ONLY catalogue: the approved SN version is a placeholder', true, (placeholderCat as any).agreements.get('provider-salesnav-linkedin_sales_navigator')?.placeholder === true);
    ev.check('3 Eligibility', 'server gate with an APPROVED but PLACEHOLDER SN agreement',
      { allowed: false, reason: 'notice_not_final' },
      await salesNavRouteGate({ organizationId: ids.ORG, initiatedBy: ids.USER } as any, 'extension', { env: LEGAL_TEST_ENV, evaluate: w.flagsOn, catalogue: placeholderCat as any, decide: decideSpy as any }));
    ev.check('3 Eligibility', 'with a placeholder SN agreement the acceptance is never decided', 0, decideSpy.mock.calls.length);
    // CONTROL: the suite's approved TEST-ONLY agreement, accepted above by the Company Admin -> the gate clears (the
    // harness gate reads this process's catalogue and the ledger the real acceptance wrote)
    ev.check('3 Eligibility', 'CONTROL: server gate with the accepted TEST-ONLY SN agreement',
      { allowed: true, reason: 'cleared' }, await w.gate({ organizationId: ids.ORG, initiatedBy: ids.USER } as any, 'extension'));
    const s1 = await checklist('C. Extension paired, account bound, the TEST-ONLY SN agreement accepted; no seat evidence yet');
    ev.check('1 Onboarding', 'agreement accepted: agreement step', 'complete', statusOf(s1, 'agreement_accepted'));
    ev.check('1 Onboarding', 'before seat evidence: subscription step is not passing', true, !['complete', 'reported'].includes(String(statusOf(s1, 'subscription_eligibility'))));
    ev.check('1 Onboarding', 'before seat evidence: submission OFF', false, s1.submissionEnabled);

    // the Super Admin actor is SERVER-RESOLVED (the role lookup is the test double of rbacService.getUserCompanyRole)
    const r = call({}, {});
    const actor = await resolveAllowanceActor(r.req, r.res, { organizationId: ids.ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: ids.SUPER }) });
    ev.check('3 Eligibility', 'resolved Super Admin actor', { userId: ids.SUPER, role: 'super_admin' }, actor ? { userId: actor.userId, role: actor.role } : null);
    const forged = await setCentralPolicy({ userId: ids.SUPER, role: 'super_admin', organizationId: ids.ORG } as any, { category: 'sales_navigator', defaultDaily: 150, maxDaily: 200 }, w.store);
    ev.check('3 Eligibility', 'a hand-built (forged) Super Admin actor is refused', { ok: false, error: 'FORBIDDEN' }, forged);
    ev.check('3 Eligibility', 'central policy set to default 150 / max 200', { ok: true }, await setCentralPolicy(actor!, { category: 'sales_navigator', defaultDaily: 150, maxDaily: 200 }, w.store));
    ev.check('3 Eligibility', 'policy in force (read back)', { defaultDaily: 150, maxDaily: 200 }, await currentPolicyMax(w.store));
    ev.check('3 Eligibility', 'company entitlement set (1000/day)', { ok: true }, await setCompanyAllowance(actor!, { organizationId: ids.ORG, entitlementDaily: 1000 }, w.store));
    ev.check('3 Eligibility', 'company entitlement (read back)', { state: 'entitled', entitlementDaily: 1000, suspended: false }, await readCompanyEntitlement(ids.ORG, w.store));
    const expires = new Date(Date.now() + 30 * 86400_000).toISOString();
    ev.check('3 Eligibility', 'Super Admin seat evidence recorded for the extension-bound member', { ok: true },
      await recordSeatEvidence(actor!, { organizationId: ids.ORG, memberId: ids.M_EXT, evidenceRef: 'SYNTH-SEAT-1-EXT', expiresAt: expires }, w.store));
    const elig = await readMemberSubscriptionEligibility(ids.ORG, ids.M_EXT, w.store);
    ev.check('3 Eligibility', 'seat evidence read back (state, mechanism, reference)', { state: 'verified', mechanism: SALESNAV_ELIGIBILITY_MECHANISM, evidenceRef: 'SYNTH-SEAT-1-EXT' },
      { state: elig.state, mechanism: elig.mechanism, evidenceRef: elig.evidenceRef });
    const audit = await pg.query(`SELECT table_name, actor_role, changed_by FROM public.salesnav_allowance_config_audit ORDER BY changed_at`).catch(() => null);
    ev.put('allowanceAudit', audit ? audit.rows : 'not readable as service_role');

    // today's allowance for the eligible account, from the database (salesnav_allowance_status via POST /status)
    const eligible = await allowance(ids.USER);
    ev.check('3 Eligibility', "eligible account: today's allowance (cap)", 150, eligible.cap);
    ev.check('3 Eligibility', 'eligible account: remaining today', 150, eligible.remaining_today);
    ev.check('3 Eligibility', 'eligible account: refusal', null, eligible.allowance_refusal);

    // gap (a): the Company Admin's per-account allocation through the REAL route, on PostgreSQL (050's trigger audits)
    const alloc = async (userId: string, role: string, body: Record<string, unknown>) => {
      const prev = mockActor.user; mockActor.user = userId;
      try {
        // G review: the tenant in the QUERY; the account by its opaque key
        const { memberId, ...rest } = body as Record<string, unknown>;
        const c = call(memberId ? { ...rest, accountKey: accountKeyFor(String(body.companyId), String(memberId)) } : rest, { companyId: String(body.companyId) });
        await allocationHandler(c.req, c.res, { store: w.store, requireTenant: requireTenant(), userCompanyRole: async () => ({ role: role as any, userId }) });
        return c.res;
      } finally { mockActor.user = prev; }
    };
    const xt = await alloc(ids.USER_NOENT, 'COMPANY_ADMIN', { companyId: ids.ORG, memberId: ids.M_EXT, suspended: true, role: 'company_admin' });
    ev.check('3 Allocation', "another company's Company Admin is refused (cross-tenant)", 403, xt._status);
    const sus = await alloc(ids.ADMIN, 'COMPANY_ADMIN', { companyId: ids.ORG, memberId: ids.M_EXT, suspended: true });
    ev.check('3 Allocation', "this company's Company Admin suspends the account", 200, sus._status);
    const suspended = await allowance(ids.USER);
    ev.check('3 Allocation', 'suspended account: allowance 0 with account_suspended (the database decides)', { cap: 0, refusal: 'account_suspended' }, { cap: suspended.cap, refusal: suspended.allowance_refusal });
    const auditRow = await pg.query(`SELECT config_table, operation, actor_id::text AS actor_id, actor_role FROM public.salesnav_allowance_config_audit
      WHERE config_table = 'salesnav_account_allowance' AND organization_id = $1 ORDER BY id DESC LIMIT 1`, [ids.ORG]);
    ev.check('3 Allocation', 'the audit row (050 DEFINER trigger): table, actor, role', { config_table: 'salesnav_account_allowance', actor_id: ids.ADMIN, actor_role: 'company_admin' },
      auditRow.rows[0] ? { config_table: auditRow.rows[0].config_table, actor_id: auditRow.rows[0].actor_id, actor_role: auditRow.rows[0].actor_role } : null);
    const res = await alloc(ids.ADMIN, 'COMPANY_ADMIN', { companyId: ids.ORG, memberId: ids.M_EXT, suspended: false });
    ev.check('3 Allocation', 'resumed', 200, res._status);
    ev.check('3 Allocation', 'CONTROL: resumed account: allowance back to the policy default 150', 150, (await allowance(ids.USER)).cap);

    // a FREE account: owned by the company, bound by its user, NO seat evidence
    expectAnswer(await extCall(bindHandler, ids.USER_FREE, { memberId: urnOf(ids.M_FREE) }), 200);
    const free = await allowance(ids.USER_FREE);
    ev.check('3 Eligibility', 'free account (no seat evidence): allowance', 0, free.cap);
    ev.check('3 Eligibility', 'free account (no seat evidence): refusal', 'not_eligible', free.allowance_refusal);
    const freeGate = await checkAccountEligibility(ids.ORG, ids.USER_FREE, w.accountDeps);
    ev.check('3 Eligibility', 'free account: the account gate refuses', { eligible: false, reason: 'subscription_unverified' }, { eligible: freeGate.eligible, reason: (freeGate as any).reason });

    // a company with NO entitlement: its (seat-verified) account gets 0
    // SN P2-B3 (CT decision E; CT 2026-12-12 on the acceptance run): ORG_NOENT has NOT accepted the SN agreement yet, so its
    // Company Admin's bind is refused AGREEMENT_REQUIRED (the BODY's code) and nothing is bound ...
    const noentBefore = await extCall(bindHandler, ids.USER_NOENT, { memberId: urnOf(ids.M_NOENT) }, {}, ids.ORG_NOENT);
    expectAnswer(noentBefore, 409, 'AGREEMENT_REQUIRED');
    ev.check('3 Eligibility', 'unentitled company, agreement NOT accepted: its Company Admin binds -> refused (P2-B3)',
      { status: 409, error: 'AGREEMENT_REQUIRED' }, { status: noentBefore.status, error: noentBefore.body?.error });
    // ... then its Company Admin accepts the TEST-ONLY version through the same accept route as step 2
    const aNoent = parseAgreement(snAgreement(AGREEMENT_VERSION) as never);
    const actorBefore = mockActor.user;
    mockActor.user = ids.USER_NOENT;
    const acceptNoent = call({
      kind: 'provider', providerKey: SN, shownVersion: aNoent.version, shownTextSha256: aNoent.textSha256,
      legalCompanyName: 'Synthetic Unentitled Co Ltd', authorityConfirmed: true, acceptedByName: 'Synthetic Unentitled Admin',
      timezone: 'Europe/London', requestedScopes: ['page_transfer'], idempotencyKey: 'sn-acc-noent-admin-0001',
    }, { companyId: ids.ORG_NOENT });
    await (acceptHandler as any)(acceptNoent.req, acceptNoent.res);
    mockActor.user = actorBefore;
    ev.check('3 Eligibility', 'unentitled company: its Company Admin accepts the TEST-ONLY version -> HTTP status', 201, acceptNoent.res._status);
    // ... so the bind now succeeds and the ENTITLEMENT checks below run on a bound, seat-verified account
    expectAnswer(await extCall(bindHandler, ids.USER_NOENT, { memberId: urnOf(ids.M_NOENT) }, {}, ids.ORG_NOENT), 200);
    await recordSeatEvidence(actor!, { organizationId: ids.ORG_NOENT, memberId: ids.M_NOENT, evidenceRef: 'SYNTH-SEAT-1-NOENT', expiresAt: expires }, w.store);
    const noent = await allowance(ids.USER_NOENT, ids.ORG_NOENT);
    ev.check('3 Eligibility', 'unentitled company: allowance', 0, noent.cap);
    ev.check('3 Eligibility', 'unentitled company: refusal', 'company_not_entitled', noent.allowance_refusal);
    // scenario-exists (CT 2026-12-12): the company_not_entitled check RAN on a real answer (never skipped, never vacuous)
    expect(noent).toMatchObject({ cap: 0, allowance_refusal: 'company_not_entitled' });
    ev.put('allowances', { eligible, free, unentitled: noent });

    const s2 = await checklist('D. Seat evidence, entitlement and policy recorded by the Super Admin');
    ev.check('1 Onboarding', 'final: subscription eligibility step', true, ['complete', 'reported'].includes(String(statusOf(s2, 'subscription_eligibility'))));
    ev.check('1 Onboarding', 'final: saved-list submission enabled', true, s2.submissionEnabled);
  });

  let run1 = '';
  it('4. saved-list URL submission: the reference URL is accepted; a disallowed parameter is refused 422 URL_REFUSED', async () => {
    const online = await extCall(openRunHandler, ids.USER, {});
    expect(online.status).toBe(200);
    await flush();
    const bad = await submit(ids.USER, DISALLOWED_URL);
    ev.check('4 Submission', 'disallowed parameter (utm_source) -> HTTP status', 422, bad.status);
    ev.check('4 Submission', 'disallowed parameter -> error', 'URL_REFUSED', bad.body?.error);
    const runsAfterBad = await pg.query('SELECT count(*)::int n FROM public.salesnav_extraction_runs WHERE organization_id = $1', [ids.ORG]);
    ev.check('4 Submission', 'runs created by the refused submission', 0, runsAfterBad.rows[0].n);
    const ok = await submit(ids.USER, REFERENCE_URL);
    ev.check('4 Submission', 'reference URL -> HTTP status', 201, ok.status);
    ev.check('4 Submission', 'reference URL -> engine selected', { state: 'running', engine: 'extension' }, { state: ok.body?.execution?.state, engine: ok.body?.execution?.engine });
    run1 = ok.body?.runId;
    const row = await runRow(run1);
    ev.check('4 Submission', 'run: canonical URL = the reference URL (sort kept)', REFERENCE_URL, row.canonical_url);
    ev.check('4 Submission', 'run: URL kind / source type', { url_kind: 'lead_list', sourceType: 'saved_lead_list' }, { url_kind: row.url_kind, sourceType: salesNavSourceType(row.url_kind) });
    ev.put('submission', { refused: bad.body, accepted: { status: ok.status, execution: ok.body?.execution, runId: run1 } });
  });

  it('5 + 6. Chrome execution of 42 synthetic leads on 2 pages -> PI ingestion: counts, dedupe, attribution, fields, locations', async () => {
    const pages = scenarioPages(urnOf(ids.M_EXT));
    const d = await drive(ids.USER, run1, ids.M_EXT, pages);
    ev.check('5 Chrome execution', 'lease claimed', 'claimed', d.claim.body?.outcome);
    ev.check('5 Chrome execution', 'pages read and submitted (POST /pages 200)', 2, d.pageBodies.filter((p) => p.status === 200).length);
    const row = await runRow(run1);
    ev.check('5 Chrome execution', 'run status after the last page', 'completed', row.status);
    ev.put('chromeRun1', { pageBodies: d.pageBodies, run: pick(row) });

    const leadsOnPages = PAGE_PLAN.page0.length + PAGE_PLAN.page1.length;
    const counts = {
      receivedRows: leadsOnPages + READER_REFUSED_ROWS,
      refusedByReader: d.readerSkipped,
      submittedToServer: d.readerLeads,
      rejectedByServer: Number(row.rejected),
      imported: Number(row.created_count),
      duplicatesSkipped: Number(row.skipped_duplicates),
      piPersons: w.pi.persons.filter((p) => p.org === ids.ORG).length,
      piSourceRecords: w.pi.sourceRecords.filter((r) => r.org === ids.ORG).length,
    };
    ev.put('countsChrome', counts);
    ev.check('6 PI results', 'rows on the synthetic pages', 46, counts.receivedRows);
    ev.check('6 PI results', 'refused (reader skipped: no name / malformed key)', READER_REFUSED_ROWS, counts.refusedByReader);
    ev.check('6 PI results', 'leads submitted to the server', leadsOnPages, counts.submittedToServer);
    ev.check('6 PI results', 'rejected by the server (fromWire)', 0, counts.rejectedByServer);
    ev.check('6 PI results', 'imported (new prospects)', DISTINCT_LEADS, counts.imported);
    ev.check('6 PI results', 'duplicates skipped (lead on two pages)', IN_RUN_DUPLICATES.length, counts.duplicatesSkipped);
    ev.check('6 PI results', 'page 2 accepted / skipped', { accepted: 20, skippedDuplicates: 2, created: 20 },
      { accepted: d.pageBodies[1]?.accepted, skippedDuplicates: d.pageBodies[1]?.skippedDuplicates, created: d.pageBodies[1]?.created });
    ev.check('6 PI results', 'leads handed to PI ingestion (duplicates removed BEFORE PI)', DISTINCT_LEADS,
      w.pi.calls.filter((c) => c.ingestionRunId === run1).reduce((a, c) => a + c.records.length, 0));
    ev.check('6 PI results', 'PI persons (no second record for a duplicate)', DISTINCT_LEADS, counts.piPersons);
    ev.check('6 PI results', 'PI source records', DISTINCT_LEADS, counts.piSourceRecords);

    // attribution + provenance on EVERY record
    const recs = w.pi.sourceRecords.filter((r) => r.org === ids.ORG);
    const attribution = {
      provider: [...new Set(recs.map((r) => r.provider))], source: [...new Set(recs.map((r) => r.normalized.source))],
      ingestionRunId: [...new Set(recs.map((r) => r.ingestionRunId))], captureTransport: [...new Set(recs.map((r) => r.raw.capture_transport))],
      externalIdPrefix: recs.every((r) => r.recordId === `salesnav:${r.raw.lead_key}`),
      externalKeyNamespace: recs.every((r) => r.normalized.person?.externalKeys?.[SALESNAV_SOURCE]?.external_id === r.raw.lead_key),
      sourceType: salesNavSourceType(row.url_kind), observedAtIsServerTime: recs.every((r) => Number.isFinite(Date.parse(r.normalized.observedAt))),
    };
    ev.put('attributionChrome', attribution);
    ev.check('6 PI results', 'attribution: source = LinkedIn Sales Navigator on every record', { provider: [SALESNAV_SOURCE], source: [SALESNAV_SOURCE] }, { provider: attribution.provider, source: attribution.source });
    ev.check('6 PI results', 'attribution: run id on every record', [run1], attribution.ingestionRunId);
    ev.check('6 PI results', 'provenance: capture transport', ['extension'], attribution.captureTransport);
    ev.check('6 PI results', 'provenance: salesnav:<lead_key> identity + linkedin_sales_navigator external key', [true, true], [attribution.externalIdPrefix, attribution.externalKeyNamespace]);
    ev.check('6 PI results', 'source type (saved list)', 'saved_lead_list', attribution.sourceType);

    // the SN-PI-DATA-CONTRACT field table: populated count per field
    const fields = fieldTable(recs, row);
    ev.put('fieldsChrome', fields);
    for (const f of fields.filter((x) => x.required.startsWith('Essential'))) {
      ev.check('6 PI results', `essential field populated: ${f.field} (of ${DISTINCT_LEADS}; ${f.expectedMissing} synthetic leads omit it)`, DISTINCT_LEADS - (f.expectedMissing ?? 0), f.populated);
    }
    ev.put('samplesChrome', [1, 2, 9, 10, 12].map((n) => sampleOf(recs.find((r) => r.raw.lead_key === syntheticLeads()[n - 1].key)!, row)));

    // separate country / state / city per sample location (G-1: a US state code / name never becomes a country)
    const locs = SAMPLE_LOCATIONS.map((text, i) => {
      const rec = recs.find((r) => r.raw.lead_key === syntheticLeads()[i].key)!;
      const p = rec.normalized.person ?? {};
      return { shown: text === '' ? '(empty)' : text, stored_original: rec.raw.location ?? null, country: p.countryCode ?? null, state_region: p.region ?? null, city: p.city ?? null,
        confidence: normalizeSalesNavLocation(rec.raw.location).confidence };
    });
    ev.put('locations', locs);
    const want: Record<string, [string | null, string | null, string | null]> = {
      'London, England, United Kingdom': ['GB', 'England', 'London'], 'Pittsburgh, PA': [null, null, null], 'Toronto, Ontario, Canada': ['CA', 'Ontario', 'Toronto'],
      'Atlanta, Georgia': [null, null, null], 'Tbilisi, Georgia': [null, null, null], 'Bengaluru, Karnataka, India': ['IN', 'Karnataka', 'Bengaluru'],
      '(empty)': [null, null, null], 'Greater Boston Area': [null, null, null],
    };
    for (const l of locs) ev.check('6 PI results', `location "${l.shown}" -> country / state / city`, want[l.shown], [l.country, l.state_region, l.city]);
    ev.check('6 PI results', 'original location text kept verbatim (London)', 'London, England, United Kingdom', locs[0].stored_original);

    // allowance consumed by this run vs the 150 allowance
    const after = await allowance(ids.USER);
    ev.put('allowanceAfterRun1', after);
    // owner D-1 (2026-12-04, F-1): THE READ is the allowance - the page's read budget is reserved at /next BEFORE the
    // read (25 per page: the list total is not known), imported or not. Supersedes harness gap 3 (charged 42 = imported).
    ev.check('6 PI results', 'allowance consumed by run 1 = read budget reserved (2 pages x 25; D-1: reading is counted, not importing)', 50, 150 - Number(after.member_remaining_today));
    ev.check('6 PI results', 'allowance consumed >= rows on the pages read (reading never exceeds what was charged)', true, 150 - Number(after.member_remaining_today) >= counts.receivedRows);
  });

  let run2 = '';
  it('6b. re-submission of the same list: a NEW run, nothing imported twice, provenance of run 1 kept', async () => {
    const before = JSON.stringify(w.pi.sourceRecords);
    const ingestCalls = w.pi.calls.length;
    const allowBefore = await allowance(ids.USER);
    const s = await submit(ids.USER, REFERENCE_URL);
    expect(s.status).toBe(201);
    run2 = s.body.runId;
    const d = await drive(ids.USER, run2, ids.M_EXT, scenarioPages(urnOf(ids.M_EXT)));
    const row = await runRow(run2);
    ev.put('chromeRun2', { pageBodies: d.pageBodies, run: pick(row) });
    ev.check('6b Re-submission', 'second run status', 'completed', row.status);
    ev.check('6b Re-submission', 'second run: imported', 0, Number(row.created_count));
    ev.check('6b Re-submission', 'second run: duplicates skipped (42 already imported + 2 in-run)', DISTINCT_LEADS + IN_RUN_DUPLICATES.length, Number(row.skipped_duplicates));
    ev.check('6b Re-submission', 'PI ingest calls made by the second run', 0, w.pi.calls.length - ingestCalls);
    // owner D-1 (F-1, the G probe on the real 050): every record was screened (already imported) and NOTHING was
    // imported, yet the read is charged - reading stops at the allowance whether or not the leads are imported
    const allowAfter = await allowance(ids.USER);
    ev.put('allowanceRun2', { before: allowBefore, after: allowAfter });
    ev.check('6b Re-submission', 'second run: allowance consumed by READING although nothing was imported (D-1; 2 pages x 25)', 50,
      Number(allowBefore.member_remaining_today) - Number(allowAfter.member_remaining_today));
    ev.check('6b Re-submission', 'PI persons after the second run', DISTINCT_LEADS, w.pi.persons.filter((p) => p.org === ids.ORG).length);
    ev.check('6b Re-submission', 'PI source records byte-identical (run 1 provenance kept)', true, JSON.stringify(w.pi.sourceRecords) === before);
    // the same recorded page posted again ingests nothing (page_already_recorded) - the route's own idempotency
    const again = await extCall(pagesHandler, ids.USER, {
      pageIndex: 0, finalUrl: REFERENCE_URL, outcome: 'ok', hasNextPage: true, listTotal: null, leads: [], reader_version: 'snr-1', attestedMemberId: urnOf(ids.M_EXT),
    }, { id: run2 });
    ev.check('6b Re-submission', 'a recorded page re-posted to a finished run is refused, nothing ingested', true, again.status !== 200 || again.body?.recorded === false);
    ev.check('6b Re-submission', 'PI ingest calls after the re-post', 0, w.pi.calls.length - ingestCalls);
  });

  it('6c. the daily allowance: a 200-lead list on an account with 150 pauses paused_daily_cap and imports no more than 150', async () => {
    const r = call({}, {});
    const actor = await resolveAllowanceActor(r.req, r.res, { organizationId: ids.ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: ids.SUPER }) });
    expectAnswer(await extCall(bindHandler, ids.USER_CAP, { memberId: urnOf(ids.M_CAP) }), 200);
    await recordSeatEvidence(actor!, { organizationId: ids.ORG, memberId: ids.M_CAP, evidenceRef: 'SYNTH-SEAT-1-CAP', expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() }, w.store);
    const start = await allowance(ids.USER_CAP);
    ev.check('6c Allowance cap', 'cap account: allowance at start', { cap: 150, remaining: 150 }, { cap: start.cap, remaining: start.member_remaining_today });
    await extCall(openRunHandler, ids.USER_CAP, {});
    await flush();
    const s = await submit(ids.USER_CAP, REFERENCE_URL);
    expect(s.status).toBe(201);
    const personsBefore = w.pi.persons.filter((p) => p.org === ids.ORG).length;
    const d = await drive(ids.USER_CAP, s.body.runId, ids.M_CAP, capPages(urnOf(ids.M_CAP), 8));
    const row = await runRow(s.body.runId);
    const imported = w.pi.persons.filter((p) => p.org === ids.ORG).length - personsBefore;
    const end = await allowance(ids.USER_CAP);
    ev.put('capRun', { pagesSubmitted: d.pageBodies.length, lastAnswer: d.last, run: pick(row), allowanceEnd: end, imported });
    ev.put('capListOffered', 8 * 25);
    ev.check('6c Allowance cap', 'run status when the allowance runs out', 'paused_daily_cap', row.status);
    ev.check('6c Allowance cap', 'imported (no more than the allowance)', 150, imported);
    ev.check('6c Allowance cap', 'pages read before the pause', 6, d.pageBodies.filter((p) => p.status === 200).length);
    ev.check('6c Allowance cap', 'allowance consumed / remaining at the end', { consumed: 150, remaining: 0 }, { consumed: 150 - Number(end.member_remaining_today), remaining: end.member_remaining_today });
  });
});

