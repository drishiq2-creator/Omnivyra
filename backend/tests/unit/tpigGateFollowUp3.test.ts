/**
 * TPIG Phase B, WS-C review follow-up #2, BEHAVIOURAL (central gate real; DB, providers and TPIG inputs doubled):
 *   N-2 resumeThreadPublish (operator resume) - the TENANT agreement, company from the thread's own account;
 *   N-3 Google Analytics / Search Console USE - ingestGa4Data, ingestGscData, /api/analytics/force-sync, the
 *       company token hand-out (getValidAccessTokenForCompany / ...SearchConsole...);
 *   N-4 finding - WhatsApp template submission to Meta (/api/whatsapp/templates POST -> submitTemplate).
 * Each: mode unset -> unchanged, ledger/resolver never called; enforce + none -> refused, nothing done; accepted ->
 * proceeds (failing control).
 */
import { ORG, approvedCatalogue, ledgerAccepting, mockReq, mockRes, setTpigMode } from '../helpers/tpigGateHarness';

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/tpigGateHarness').__db.from(t), rpc: jest.fn() } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => require('../helpers/tpigGateHarness').__db.from(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../db/queries', () => ({ ...jest.requireActual('../../db/queries'), getScheduledPost: jest.fn() }));
jest.mock('../../services/creator/publishingOrganizationResolver', () => ({
  resolvePublishingOrganization: jest.fn(async () => '11111111-1111-4111-8111-111111111111'),
}));
jest.mock('../../services/providers/providerCostGovernor', () => ({
  authorizeProviderCall: jest.fn(() => ({ allowed: false, reason: 'test_stop_after_gate' })),
  recordProviderUsage: jest.fn(),
}));
jest.mock('../../services/analyticsIntegrationServiceProviders', () => ({
  ...jest.requireActual('../../services/analyticsIntegrationServiceProviders'),
  getAnalyticsIntegration: jest.fn(async () => null),
  getAnalyticsIntegrationForProvider: jest.fn(async () => null),
}));
jest.mock('../../middleware/authMiddleware', () => ({ requireCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../services/analyticsManualSync', () => ({
  enqueueManualSync: jest.fn(async () => ({ status: 'queued' })), getManualSyncStatus: jest.fn(),
}));
jest.mock('../../services/analyticsIntegrationService', () => ({
  getActiveProperty: jest.fn(async () => ({ property_id: 'p' })),
  getActiveSearchConsoleProperty: jest.fn(async () => ({ property_id: 's' })),
  resolveGa4IngestionContext: jest.fn(),
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../services/rbacService', () => ({
  enforceRole: jest.fn(async () => ({ userId: '33333333-3333-4333-8333-333333333333' })),
  Role: { COMPANY_ADMIN: 'COMPANY_ADMIN', SUPER_ADMIN: 'SUPER_ADMIN' },
}));
jest.mock('../../services/whatsappBroadcastService', () => ({ loadOwnedSenderAccount: jest.fn(async () => ({ ok: true, account: {} })) }));
jest.mock('../../services/whatsappAvailability', () => ({ refuseIfWhatsAppDisabled: jest.fn(() => false), assertWhatsAppEnabled: jest.fn() }));
jest.mock('../../auth/metaAuthService', () => ({ getValidAccessToken: jest.fn(async () => { throw new Error('meta reached'); }) }));
jest.mock('../../services/tpig/integrationAgreementLedger', () => ({
  ...jest.requireActual('../../services/tpig/integrationAgreementLedger'),
  readTpigRows: jest.fn(),
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const db = require('../helpers/tpigGateHarness').__db;
const ledger = require('../../services/tpig/integrationAgreementLedger');
const catalogue = require('../../services/tpig/agreementCatalogue');
const queries = require('../../db/queries');
const orgResolver = require('../../services/creator/publishingOrganizationResolver');
const governor = require('../../services/providers/providerCostGovernor');
const providers = require('../../services/analyticsIntegrationServiceProviders');
const manualSync = require('../../services/analyticsManualSync');
const metaAuth = require('../../auth/metaAuthService');
const { resumeThreadPublish } = require('../../services/threadRuntime/threadPublishOrchestrator');
const { ingestGa4Data } = require('../../services/ga4IngestionService');
const { ingestGscData } = require('../../services/gscIngestionService');
const sync = require('../../services/analyticsIntegrationServiceSync');
/* eslint-enable @typescript-eslint/no-var-requires */

const CAT = approvedCatalogue();
let log: jest.SpyInstance;
beforeEach(() => {
  log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const m of ['warn', 'info', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  setTpigMode(undefined);
  db.reset();
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
});
afterAll(() => setTpigMode(undefined));
const enforce = (a: 'all' | string[]) => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, a)); };
const unread = () => { expect(ledger.readTpigRows).not.toHaveBeenCalled(); expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled(); };

describe('N-2 resumeThreadPublish (operator resume)', () => {
  const resumed = () => log.mock.calls.some((c) => String(c[0]).includes('resumeThreadPublish invoked'));
  beforeEach(() => queries.getScheduledPost.mockResolvedValue({ id: 'root-1', is_thread_start: true, social_account_id: 'acc-1', user_id: 'u1', platform: 'x' }));
  it('mode unset: resumes as today; the company is not resolved; ledger never read', async () => {
    await resumeThreadPublish({ root_scheduled_post_id: 'root-1' });
    expect(resumed()).toBe(true);
    expect(orgResolver.resolvePublishingOrganization).not.toHaveBeenCalled();
    unread();
  });
  it('enforce, tenant has not accepted: nothing is published; FAILED with the reason', async () => {
    enforce([]);
    const r = await resumeThreadPublish({ root_scheduled_post_id: 'root-1' });
    expect(r).toMatchObject({ status: 'FAILED', published_count: 0 });
    expect(r.message).toContain('TPIG_AGREEMENT_REQUIRED:social:x');
    expect(resumed()).toBe(false);
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledWith({ socialAccountId: 'acc-1' });
    expect(db.writes()).toEqual([]);
  });
  it('enforce, accepted: resumes (control)', async () => {
    enforce('all');
    await resumeThreadPublish({ root_scheduled_post_id: 'root-1' });
    expect(resumed()).toBe(true);
  });
});

describe('N-3 GA4 / Search Console ingestion', () => {
  const ga = () => ingestGa4Data({ companyId: ORG, rows: [] });
  const gsc = () => ingestGscData({ companyId: ORG, rows: [] });
  it('mode unset: both reach the provider governor as today; ledger never read', async () => {
    await expect(ga()).rejects.toThrow('provider_governor_blocked:ga4:test_stop_after_gate');
    await expect(gsc()).rejects.toThrow(/provider_governor_blocked/);
    unread();
  });
  it('enforce, none: stopped with the TPIG reason BEFORE the governor/provider', async () => {
    enforce([]);
    await expect(ga()).rejects.toThrow('integration_agreement_blocked:TPIG_AGREEMENT_REQUIRED:analytics:google_analytics');
    await expect(gsc()).rejects.toThrow('integration_agreement_blocked:TPIG_AGREEMENT_REQUIRED:analytics:google_search_console');
    expect(governor.authorizeProviderCall).not.toHaveBeenCalled();
  });
  it('enforce, accepted: reaches the governor (control)', async () => {
    enforce('all');
    await expect(ga()).rejects.toThrow('provider_governor_blocked');
    expect(governor.authorizeProviderCall).toHaveBeenCalled();
  });
});

describe('N-3 /api/analytics/force-sync', () => {
  const post = async (capability: string) => {
    const res = mockRes();
    await require('../../../pages/api/analytics/force-sync').default(mockReq({ method: 'POST', body: { companyId: ORG, capability } }), res);
    return res;
  };
  it('mode unset: queued as today; ledger never read', async () => {
    await post('google_analytics');
    expect(manualSync.enqueueManualSync).toHaveBeenCalled();
    unread();
  });
  it('enforce, none: 403 for the capability provider; nothing queued', async () => {
    enforce([]);
    const res = await post('gsc');
    expect([res.statusCode, res.body?.provider]).toEqual([403, 'analytics:google_search_console']);
    expect(manualSync.enqueueManualSync).not.toHaveBeenCalled();
  });
  it('enforce, accepted: queued (control)', async () => {
    enforce('all');
    await post('google_analytics');
    expect(manualSync.enqueueManualSync).toHaveBeenCalled();
  });
});

describe('N-3 company token hand-out', () => {
  it('mode unset: the integration is read as today; ledger never read', async () => {
    await sync.getValidAccessTokenForCompany(ORG);
    await sync.getValidSearchConsoleAccessTokenForCompany(ORG);
    expect(providers.getAnalyticsIntegration).toHaveBeenCalledWith(ORG);
    expect(providers.getAnalyticsIntegrationForProvider).toHaveBeenCalled();
    unread();
  });
  it('enforce, none: no token and the integration is never read', async () => {
    enforce([]);
    expect(await sync.getValidAccessTokenForCompany(ORG)).toBeNull();
    expect(await sync.getValidSearchConsoleAccessTokenForCompany(ORG)).toBeNull();
    expect(providers.getAnalyticsIntegration).not.toHaveBeenCalled();
    expect(providers.getAnalyticsIntegrationForProvider).not.toHaveBeenCalled();
  });
  it('enforce, accepted: read (control)', async () => {
    enforce('all');
    await sync.getValidAccessTokenForCompany(ORG);
    expect(providers.getAnalyticsIntegration).toHaveBeenCalled();
  });
});

describe('WhatsApp template submission (POST /api/whatsapp/templates)', () => {
  const post = async () => {
    const res = mockRes();
    await require('../../../pages/api/whatsapp/templates/index').default(mockReq({ method: 'POST', body: {
      company_id: ORG, social_account_id: 'wa-1', template_name: 't', template_category: 'MARKETING', components: [],
    } }), res);
    return res;
  };
  it('mode unset: submitted as today (row written, Meta reached); ledger never read', async () => {
    await post();
    expect(db.wrote('whatsapp_templates')).toBe(true);
    expect(metaAuth.getValidAccessToken).toHaveBeenCalled();
    unread();
  });
  it('enforce, none: 403 social:whatsapp; no template row, Meta never reached', async () => {
    enforce([]);
    const res = await post();
    expect([res.statusCode, res.body?.provider]).toEqual([403, 'social:whatsapp']);
    expect(db.writes()).toEqual([]);
    expect(metaAuth.getValidAccessToken).not.toHaveBeenCalled();
  });
  it('enforce, accepted: submitted (control)', async () => {
    enforce('all');
    await post();
    expect(metaAuth.getValidAccessToken).toHaveBeenCalled();
  });
});
