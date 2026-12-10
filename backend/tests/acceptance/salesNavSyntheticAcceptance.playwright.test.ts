/**
 * SN-SYNTHETIC-ACCEPTANCE, part 2 of 3: the SAME scenario through the MANAGED PLAYWRIGHT engine, with a FAKE browser
 * driver (no browser is launched, no network): the same synthetic pages, served from memory, read by THE reader through
 * the engine's REAL code - POST /api/salesnav/extractions (engine selection -> active_route 'rpa', reason
 * 'playwright_eligible') -> the REAL worker dispatcher (workerDispatch/salesNavDispatchLoop.createSalesNavDispatcher:
 * scan -> governance -> claim -> prepare -> driveRunUnderLease) -> the REAL Playwright reader
 * (rpaWorker/salesNavPlaywrightReader.createSalesNavPlaywrightReader) -> submitPage -> the same PI path.
 *
 * THE FAKE-DRIVER SEAM (test code only): SalesNavDispatcherDeps.readerSession (the ReaderSessionPort of
 * workerDispatch/salesNavDispatchPorts.ts, normally salesNavReaderSessionPort -> browserSecurity.openSalesNavReaderSession,
 * the only launch site). Its open() here returns a session whose readPage is the REAL Playwright reader over
 * secureTargetDouble (helpers/secureBrowserDouble) wrapping a JSDOM page double (harness jsdomPage: goto / url / evaluate).
 * Also injected: the TenantSessionEligibility port (production: RPA_TENANT_SESSION_ELIGIBILITY = login_disabled,
 * owner decision #17), the entitlement port, rpaLoginDisabled:false in engine selection, and the worker availability.
 * Not exercised: the real browser launcher, egress proxy, secure context, session restore / decryption - see the report.
 * Synthetic success here is NOT live extraction.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, import/first */
import { FakeTpigDb } from '../helpers/fakeTpigDb';

const mockTpig = new FakeTpigDb();
const mockActor = { user: '' };
let mockCat: unknown = null;

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
// CT SAFETY ruling: the server gate requires a FINAL notice; the repository's is a placeholder. TEST ONLY (as the
// Chrome suite does at its step C): the same version and text, its wording status treated as final.
jest.mock('../../services/salesNav/restrictionAck', () => {
  const actual = jest.requireActual('../../services/salesNav/restrictionAck');
  return { ...actual, SALESNAV_RESTRICTION_ACK: { ...actual.SALESNAV_RESTRICTION_ACK, status: 'final' } };
});
jest.mock('../../db/writeOwner', () => ({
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
jest.mock('../../../lib/security/safeFetch', () => ({ safeFetch: jest.fn(async (u: string) => { throw new Error(`harness: unexpected egress ${u}`); }) }));

import type { Client } from 'pg';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import acceptHandler from '../../../pages/api/integration-governance/accept';
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import { registerSignedDocumentUrlProvider } from '../../services/tpig/documentUrlProvider';
import { __resetPostCommitHooksForTests } from '../../services/tpig/postCommitHooks';
import { submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { extensionSessionsPresence, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { evaluateExecutionGovernance } from '../../services/automationControlPlane/executionGovernance';
import { createSalesNavDispatcher, type DriveReport } from '../../services/workerDispatch/salesNavDispatchLoop';
import type { ReaderSessionPort } from '../../services/workerDispatch/salesNavDispatchPorts';
import { workerIdentity } from '../../services/workerDispatch/workerIdentity';
import { createSalesNavPlaywrightReader } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { resolveAllowanceActor } from '../../services/salesNav/allowanceActor';
import { allowanceStatusToday, bindSalesNavMember } from '../../services/salesNav/store';
import { recordSeatEvidence, setCentralPolicy, setCompanyAllowance } from '../../services/salesNav/allowancePolicy';
import { SALESNAV_SOURCE, salesNavSourceType } from '../../services/salesNav/contract';
import { recordSalesNavAck, SALESNAV_RESTRICTION_ACK } from '../../services/salesNav/restrictionAck';
import { secureTargetDouble } from '../helpers/secureBrowserDouble';
import {
  buildWorld, call, describePg, DISTINCT_LEADS, evidence, fieldTable, idsFor, IN_RUN_DUPLICATES, jsdomPage, openPg, PAGE_PLAN,
  READER_REFUSED_ROWS, REFERENCE_URL, ackLedgerDouble, SAMPLE_LOCATIONS, sampleOf, scenarioPages, seedCompanies, syntheticLeads, urnOf, pick, type World,
} from './salesNavSyntheticAcceptance.harness';

const ids = idsFor('2');
const SN = 'salesnav:linkedin_sales_navigator';
const ev = evidence('playwright');
const AGREEMENT_VERSION = 'synthetic-acceptance-sn-1';
const snAgreement = (version: string) => ({
  agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: SN, version, status: 'approved',
  publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'Synthetic acceptance-test Sales Navigator agreement (TEST ONLY)',
  sections: [{ heading: 'Synthetic section', body: `Synthetic acceptance-test terms, version ${version}. Not agreement wording.` }], scopes: ['page_transfer'],
});
const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-synthetic-1', status: 'approved',
  publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'General (synthetic)', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };

let pg: Client;
let w: World;
const savedTpigEnv = process.env.TPIG_ACCEPTANCE_ENABLED;
const WORKER = workerIdentity({ workerId: 'synthetic-acceptance-worker', bootNonce: 'acc00001' })!;

function requireTenant() {
  return (async (_req: any, res: any, companyId: any) => {
    const member = mockTpig.tables.user_company_roles.some((r) => r.user_id === mockActor.user && r.company_id === companyId && r.status === 'active');
    if (!member) { res.status(403).json({ error: 'Tenant access denied' }); return null; }
    return { userId: mockActor.user } as any;
  }) as any;
}
/** A managed-browser session exists for the run's own user (production: login_disabled, owner decision #17). */
const SESSIONS_TEST_DOUBLE = { forMember: async (i: { userId?: string | null }) => (i.userId === ids.USER ? { eligible: true as const, sessionRef: 'rpa_sessions:synthetic' } : { eligible: false as const, reason: 'no_session' as const }) };
function engineDeps(): EngineSelectionDeps {
  return {
    gate: w.gate, governance: w.governance, store: w.store,
    rpaLoginDisabled: false,                                                  // TEST DI ONLY: the production constant is true
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) } as any,
    presence: extensionSessionsPresence(w.store.table),                       // no extension online -> Playwright
    worker: { available: async () => true }, sessions: SESSIONS_TEST_DOUBLE as any,
  };
}
async function submit(url: string) {
  mockActor.user = ids.USER;
  const c = call({ url }, { companyId: ids.ORG });
  await submitExtractionHandler(c.req, c.res, { requireTenant: requireTenant(), legalCleared: w.legalCleared, engine: engineDeps(), emit: async () => undefined });
  return { status: c.res._status as number, body: c.res._json as any };
}

/** THE fake driver: the ReaderSessionPort seam, the REAL Playwright reader over a JSDOM page double. */
function fakeReaderSessions(pages: Map<string, string>) {
  const opened: Array<ReturnType<typeof jsdomPage>> = [];
  const port: ReaderSessionPort = {
    ready: async () => true,
    async open({ memberId }) {
      const page = jsdomPage(pages);
      opened.push(page);
      const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page as any), actingMemberUrn: urnOf(memberId), urlKind: 'lead_list' });
      if (reader.ok === false) return { ok: false, code: 'reader_missing' };
      return { ok: true, session: { readPage: reader.readPage, observedMemberId: memberId, readerVersion: 'snr-1', close: async () => undefined } };
    },
  };
  return { port, opened };
}
async function dispatchOnce(pages: Map<string, string>) {
  const reports: DriveReport[] = [];
  const fake = fakeReaderSessions(pages);
  const dispatcher = createSalesNavDispatcher({
    identity: WORKER, table: w.store.table, sessions: SESSIONS_TEST_DOUBLE as any,
    governance: async (ctx, engine) => {
      const g = await evaluateExecutionGovernance(ctx, engine, { gate: w.gate, governance: w.governance, store: w.store });
      return g.decision === 'open' ? { decision: 'open' } : { decision: g.decision, reason: g.reason };
    },
    entitlement: async () => ({ decision: 'allowed' }),
    readerSession: fake.port,
    loopDeps: { store: w.store, gate: w.gate, governance: w.governance, legalCleared: w.legalCleared, screen: w.pi.screen as any, ingest: w.pi.ingest as any },
    heartbeatWrite: async () => ({ ok: true, error: null }) as any,
    report: (r) => reports.push(r), capacity: 1, perOrg: 1, paceMs: 0, readDeadlineMs: 20_000,
    log: () => undefined,
  });
  const tick = await dispatcher.tick();
  await dispatcher.idle();
  dispatcher.stop();
  const results = fake.opened.flatMap((p) => p.results);
  return { tick, reports, unmatched: fake.opened.flatMap((p) => p.unmatched), visited: fake.opened.flatMap((p) => p.visited), readerSkipped: results.reduce((a, r) => a + Number(r.skipped ?? 0), 0), readerLeads: results.reduce((a, r) => a + r.leads.length, 0) };
}
async function runRow(runId: string) { return (await pg.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [runId])).rows[0]; }

describePg('SN synthetic acceptance - MANAGED PLAYWRIGHT engine, fake browser driver (synthetic data, no live extraction)', () => {
  beforeAll(async () => {
    process.env.TPIG_ACCEPTANCE_ENABLED = 'true';
    registerSignedDocumentUrlProvider(null);
    __resetPostCommitHooksForTests();
    pg = await openPg();
    await seedCompanies(pg, [[ids.ORG, 'Synthetic Acceptance Co (playwright)']]);
    mockTpig.tables.user_company_roles.push(
      { user_id: ids.ADMIN, company_id: ids.ORG, role: 'COMPANY_ADMIN', status: 'active' },
      { user_id: ids.USER, company_id: ids.ORG, role: 'CONTENT_CREATOR', status: 'active' },
    );
    mockCat = loadAgreementCatalogue(catalogueJson as never, [general, snAgreement(AGREEMENT_VERSION)] as never);
    w = buildWorld(pg, mockTpig);
    // the same preconditions as the Chrome suite (proven there step by step): agreement, binding, policy, evidence, entitlement
    const a = parseAgreement(snAgreement(AGREEMENT_VERSION) as never);
    mockActor.user = ids.ADMIN;
    const acc = call({ kind: 'provider', providerKey: SN, shownVersion: a.version, shownTextSha256: a.textSha256, legalCompanyName: 'Synthetic Acceptance Co Ltd',
      authorityConfirmed: true, acceptedByName: 'Synthetic Admin', timezone: 'Europe/London', requestedScopes: ['page_transfer'], idempotencyKey: 'sn-acc-pw-admin-0001' }, { companyId: ids.ORG });
    await (acceptHandler as any)(acc.req, acc.res);
    expect(acc.res._status).toBe(201);
    expect(await bindSalesNavMember({ organizationId: ids.ORG, initiatedBy: ids.USER }, 'extension', ids.M_EXT, w.store)).toEqual({ bound: true });
    // the LinkedIn notice acknowledged for both transports (the REAL recordSalesNavAck; its ledger write is the double)
    for (const transport of ['extension', 'rpa'] as const) {
      await recordSalesNavAck({ organizationId: ids.ORG, initiatedBy: ids.USER }, { transport, shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 }, { record: ackLedgerDouble(mockTpig), notice: SALESNAV_RESTRICTION_ACK });
    }
    const r = call({}, {});
    const actor = await resolveAllowanceActor(r.req, r.res, { organizationId: ids.ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: ids.SUPER }) });
    expect(await setCentralPolicy(actor!, { category: 'sales_navigator', defaultDaily: 150, maxDaily: 200 }, w.store)).toEqual({ ok: true });
    expect(await setCompanyAllowance(actor!, { organizationId: ids.ORG, entitlementDaily: 1000 }, w.store)).toEqual({ ok: true });
    expect(await recordSeatEvidence(actor!, { organizationId: ids.ORG, memberId: ids.M_EXT, evidenceRef: 'SYNTH-SEAT-2-EXT', expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() }, w.store)).toEqual({ ok: true });
  });
  afterAll(async () => {
    ev.write();
    if (savedTpigEnv === undefined) delete process.env.TPIG_ACCEPTANCE_ENABLED; else process.env.TPIG_ACCEPTANCE_ENABLED = savedTpigEnv;
    if (pg) await pg.end();
  });

  let run1 = '';
  it('7a. the reference URL is selected for the managed Playwright engine', async () => {
    const allowance = await allowanceStatusToday(ids.ORG, ids.M_EXT, w.store);
    ev.check('7 Playwright', "account allowance today (database)", 150, allowance === 'unreadable' ? null : allowance.memberAllowance);
    const s = await submit(REFERENCE_URL);
    run1 = s.body?.runId ?? '';
    ev.check('7 Playwright', 'reference URL -> HTTP status', 201, s.status);
    ev.check('7 Playwright', "engine selected ('cloud_browser' = the managed Playwright engine, in the customer's words)", 'cloud_browser', s.body?.execution?.engine);
    const row = await runRow(s.body.runId);
    ev.check('7 Playwright', 'run row: route / selection reason', { active_route: 'rpa', engine_selection_reason: 'playwright_eligible' }, { active_route: row.active_route, engine_selection_reason: row.engine_selection_reason });
    ev.put('pwSubmission', { status: s.status, execution: s.body?.execution, runId: s.body?.runId });
  });

  it('7b. the REAL dispatcher drives the run through the fake driver: same counts, dedupe, attribution and fields as Chrome', async () => {
    const pages = scenarioPages(urnOf(ids.M_EXT));
    const d = await dispatchOnce(pages);
    ev.put('pwDispatch', { tick: d.tick, reports: d.reports, visited: d.visited, unmatchedEvaluations: d.unmatched });
    ev.check('7 Playwright', 'dispatcher: one candidate picked', { candidates: 1, started: 1 }, { candidates: d.tick.candidates, started: d.tick.started });
    ev.check('7 Playwright', 'drive result', { stoppedBy: 'stop:completed', pagesSubmitted: 2 }, { stoppedBy: d.reports[0]?.stoppedBy, pagesSubmitted: d.reports[0]?.pagesSubmitted });
    ev.check('7 Playwright', 'pages the fake browser served (the commanded URLs only)', [...pages.keys()], d.visited);
    const row = await runRow(run1);
    ev.put('pwRun1', pick(row));
    const leadsOnPages = PAGE_PLAN.page0.length + PAGE_PLAN.page1.length;
    const counts = {
      receivedRows: leadsOnPages + READER_REFUSED_ROWS, refusedByReader: d.readerSkipped, submittedToServer: d.readerLeads,
      rejectedByServer: Number(row.rejected), imported: Number(row.created_count), duplicatesSkipped: Number(row.skipped_duplicates),
      piPersons: w.pi.persons.filter((p) => p.org === ids.ORG).length, piSourceRecords: w.pi.sourceRecords.filter((r) => r.org === ids.ORG).length,
    };
    ev.put('countsPlaywright', counts);
    ev.check('7 Playwright', 'run status', 'completed', row.status);
    ev.check('7 Playwright', 'counts (rows / refused / submitted / rejected / imported / duplicates / persons / records)',
      { receivedRows: 46, refusedByReader: READER_REFUSED_ROWS, submittedToServer: leadsOnPages, rejectedByServer: 0, imported: DISTINCT_LEADS, duplicatesSkipped: IN_RUN_DUPLICATES.length, piPersons: DISTINCT_LEADS, piSourceRecords: DISTINCT_LEADS },
      counts);
    const recs = w.pi.sourceRecords.filter((r) => r.org === ids.ORG);
    const attribution = {
      provider: [...new Set(recs.map((r) => r.provider))], source: [...new Set(recs.map((r) => r.normalized.source))],
      ingestionRunId: [...new Set(recs.map((r) => r.ingestionRunId))], captureTransport: [...new Set(recs.map((r) => r.raw.capture_transport))],
      sourceType: salesNavSourceType(row.url_kind),
    };
    ev.put('attributionPlaywright', attribution);
    ev.check('7 Playwright', 'attribution (source / run id / transport / source type)',
      { provider: [SALESNAV_SOURCE], source: [SALESNAV_SOURCE], ingestionRunId: [run1], captureTransport: ['rpa'], sourceType: 'saved_lead_list' }, attribution);
    const fields = fieldTable(recs, row);
    ev.put('fieldsPlaywright', fields);
    for (const f of fields.filter((x) => x.required.startsWith('Essential'))) {
      ev.check('7 Playwright', `essential field populated: ${f.field}`, DISTINCT_LEADS - (f.expectedMissing ?? 0), f.populated);
    }
    ev.put('samplesPlaywright', [1, 2, 9, 10, 12].map((n) => sampleOf(recs.find((r) => r.raw.lead_key === syntheticLeads()[n - 1].key)!, row)));
    const locs = SAMPLE_LOCATIONS.map((text, i) => {
      const p = recs.find((r) => r.raw.lead_key === syntheticLeads()[i].key)!.normalized.person ?? {};
      return { shown: text === '' ? '(empty)' : text, country: p.countryCode ?? null, state_region: p.region ?? null, city: p.city ?? null };
    });
    ev.put('locationsPlaywright', locs);
    // identical canonical records to what Chrome would produce for the same pages: only the transport differs
    const normalizedOnly = recs.map((r) => ({ id: r.recordId, person: r.normalized.person, account: r.normalized.account }));
    ev.put('pwNormalizedDigest', normalizedOnly.length);
    const after = await allowanceStatusToday(ids.ORG, ids.M_EXT, w.store);
    // owner D-1 (2026-12-04, F-1): the read budget reserved before each read (2 pages x 25), imported or not - the
    // same as the Chrome engine. Supersedes harness gap 3 (42 = imported).
    ev.check('7 Playwright', 'allowance consumed = read budget reserved (2 pages x 25; D-1)', 50, after === 'unreadable' ? null : after.memberConsumed);
  });

  it('7c. re-submission through Playwright: nothing imported twice, run-1 provenance kept', async () => {
    const before = JSON.stringify(w.pi.sourceRecords);
    const calls = w.pi.calls.length;
    const s = await submit(REFERENCE_URL);
    expect(s.status).toBe(201);
    const d = await dispatchOnce(scenarioPages(urnOf(ids.M_EXT)));
    const row = await runRow(s.body.runId);
    ev.put('pwRun2', pick(row));
    ev.check('7 Playwright', 're-submission: status / imported / duplicates skipped', { status: 'completed', created: 0, skipped: DISTINCT_LEADS + IN_RUN_DUPLICATES.length },
      { status: row.status, created: Number(row.created_count), skipped: Number(row.skipped_duplicates) });
    ev.check('7 Playwright', 're-submission: PI ingest calls / records unchanged', { calls: 0, unchanged: true }, { calls: w.pi.calls.length - calls, unchanged: JSON.stringify(w.pi.sourceRecords) === before });
    ev.check('7 Playwright', 're-submission: drive result', 'stop:completed', d.reports[0]?.stoppedBy);
  });
});
