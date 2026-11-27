/**
 * TPIG Phase B, WS-C review follow-up B-1(c) + the remaining route-level seams, BEHAVIOURAL through the real routes:
 *   Google Analytics / Search Console OAuth: /api/analytics/connect/google (start) and .../google/callback
 *   WordPress plugin: /register, /setup-session, /setup/connect (consume), /token-exchange, /sync (inbound USE)
 *   /api/accounts/[platform]/test (provider call with the account token)
 * Per entry point: mode unset -> unchanged, ledger never read; enforce + none -> refused (403/503 JSON, or for the
 * OAuth callback a redirect with the code), nothing persisted / provider not called; enforce + accepted -> proceeds.
 */
import { createHash } from 'crypto';
import { ORG, USER, approvedCatalogue, ledgerAccepting, mockReq, mockRes, setTpigMode } from '../helpers/tpigGateHarness';

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/tpigGateHarness').__db.from(t), rpc: jest.fn() } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => require('../helpers/tpigGateHarness').__db.from(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'test', OAUTH_STATE_HMAC_KEY: 'tpig-follow-up' } }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../middleware/authMiddleware', () => ({ requireCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../services/analyticsIntegrationService', () => ({
  connectGoogleAnalytics: jest.fn(async () => ({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?ga' })),
  connectGoogleSearchConsole: jest.fn(async () => ({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?gsc' })),
  handleGoogleOAuthCallback: jest.fn(async () => ({ companyId: '11111111-1111-4111-8111-111111111111', integration: { id: 'i', status: 'connected' }, properties: [{ id: 'p' }], returnTo: '/integrations', flow: 'ga4' })),
}));
jest.mock('../../auth/getBaseUrl', () => ({ getBaseUrl: () => 'http://localhost:3000' }));
jest.mock('../../auth/oauthState', () => ({ decodeOAuthState: jest.fn(), isCallbackStateInvalid: jest.fn(() => false), encodeOAuthState: jest.fn() }));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'localhost' }));
jest.mock('../../services/superAdminSession', () => ({ getLegacySuperAdminSession: jest.fn(() => null) }));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../services/rbacService', () => ({
  enforceRole: jest.fn(async () => ({ userId: '33333333-3333-4333-8333-333333333333' })),
  Role: { COMPANY_ADMIN: 'COMPANY_ADMIN', SUPER_ADMIN: 'SUPER_ADMIN' },
}));
jest.mock('../../services/auditEventService', () => ({ recordAuditEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/websiteService', () => ({
  createWebsite: jest.fn(async () => ({ id: 'web-new' })),
  createWebsiteConnection: jest.fn(async () => ({ id: 'conn-new' })),
  normalizeWebsiteUrl: (u: string) => u,
}));
jest.mock('../../services/wordpressPluginService', () => ({
  ...jest.requireActual('../../services/wordpressPluginService'),
  registerWordPressPlugin: jest.fn(async () => ({ id: 'reg-1', nonce: 'n' })),
}));
jest.mock('../../services/wordpressPluginSetupService', () => ({
  ...jest.requireActual('../../services/wordpressPluginSetupService'),
  createWordPressSetupSession: jest.fn(async () => ({ setupToken: 'ovsetup_x' })),
}));
jest.mock('../../auth/tokenStore', () => ({ getToken: jest.fn(async () => null) }));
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
const gov = require('../../services/tpig/governanceService');
const ga = require('../../services/analyticsIntegrationService');
const { decodeOAuthState } = require('../../auth/oauthState');
const wpService = require('../../services/wordpressPluginService');
const wpSetup = require('../../services/wordpressPluginSetupService');
const websiteService = require('../../services/websiteService');
const tokenStore = require('../../auth/tokenStore');
const { LEDGER_UNREADABLE } = jest.requireActual('../../services/tpig/integrationAgreementLedger');
/* eslint-enable @typescript-eslint/no-var-requires */

const CAT = approvedCatalogue();
const route = (p: string) => require(`../../../pages/api/${p}`).default;
async function call(p: string, req: Record<string, unknown>) {
  const res = mockRes();
  await route(p)(mockReq(req), res);
  return res;
}
let assertSpy: jest.SpyInstance;
beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  for (const m of ['warn', 'info', 'log', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  setTpigMode(undefined);
  db.reset();
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
  decodeOAuthState.mockReturnValue({ valid: true, companyId: ORG, userId: USER, returnTo: '/integrations', flow: 'gsc' });
});
afterAll(() => setTpigMode(undefined));
const enforce = (accepted: 'all' | string[]) => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, accepted)); };
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

type EP = {
  name: string; provider: string; okStatus: number;
  setup?: () => void; invoke: () => Promise<any>; proceeded: () => boolean;
  /** OAuth callback: refusal is a redirect, not JSON. */ redirect?: boolean;
};
const EPS: EP[] = [
  {
    name: 'GA start (/api/analytics/connect/google, google_analytics)', provider: 'analytics:google_analytics', okStatus: 200,
    invoke: () => call('analytics/connect/google', { method: 'POST', body: { companyId: ORG, capability: 'google_analytics' } }),
    proceeded: () => ga.connectGoogleAnalytics.mock.calls.length > 0,
  },
  {
    name: 'GSC start (/api/analytics/connect/google, gsc)', provider: 'analytics:google_search_console', okStatus: 200,
    invoke: () => call('analytics/connect/google', { method: 'POST', body: { companyId: ORG, capability: 'gsc' } }),
    proceeded: () => ga.connectGoogleSearchConsole.mock.calls.length > 0,
  },
  {
    name: 'GA/GSC callback (direct, no start)', provider: 'analytics:google_search_console', okStatus: 302, redirect: true,
    invoke: () => call('analytics/connect/google/callback', { query: { code: 'c', state: 's' } }),
    proceeded: () => ga.handleGoogleOAuthCallback.mock.calls.length > 0,
  },
  {
    name: 'WordPress plugin register', provider: 'cms:wordpress_plugin', okStatus: 201,
    setup: () => db.set('websites', { id: 'web-1' }),
    invoke: () => call('wordpress-plugin/register', { method: 'POST', body: { company_id: ORG, website_id: 'web-1', site_url: 'https://wp.example.test', plugin_site_id: 'p1' } }),
    proceeded: () => wpService.registerWordPressPlugin.mock.calls.length > 0,
  },
  {
    name: 'WordPress plugin setup-session', provider: 'cms:wordpress_plugin', okStatus: 201,
    invoke: () => call('wordpress-plugin/setup-session', { method: 'POST', body: { company_id: ORG } }),
    proceeded: () => wpSetup.createWordPressSetupSession.mock.calls.length > 0,
  },
  {
    name: 'WordPress plugin setup/connect (consume a setup token)', provider: 'cms:wordpress_plugin', okStatus: -1,
    setup: () => db.set('wordpress_plugin_setup_sessions', { id: 'ss-1', company_id: ORG, website_id: null, connection_id: null, expected_domain: '', status: 'pending' }),
    invoke: () => call('wordpress-plugin/setup/connect', { method: 'POST', body: { setup_token: 'ovsetup_x', site_url: 'https://wp.example.test', plugin_site_id: 'p1' } }),
    proceeded: () => websiteService.createWebsite.mock.calls.length > 0,
  },
  {
    name: 'WordPress plugin token-exchange', provider: 'cms:wordpress_plugin', okStatus: 200,
    setup: () => db.set('wordpress_plugin_registrations', { id: 'reg-1', company_id: ORG, website_id: 'web-1', auth_nonce_hash: sha('nonce-1'), revoked_at: null }),
    invoke: () => call('wordpress-plugin/token-exchange', { method: 'POST', body: { registration_id: 'reg-1', nonce: 'nonce-1' } }),
    proceeded: () => db.wrote('wordpress_plugin_registrations'),
  },
  {
    name: 'WordPress plugin sync (inbound USE from the external plugin)', provider: 'cms:wordpress_plugin', okStatus: 202,
    setup: () => db.set('wordpress_plugin_registrations', { id: 'reg-1', company_id: ORG, website_id: 'web-1', connection_id: null, status: 'connected', revoked_at: null }),
    invoke: () => call('wordpress-plugin/sync', { method: 'POST', headers: { authorization: 'Bearer ovwp_token' }, body: { event_type: 'heartbeat.ping', payload: {} } }),
    proceeded: () => db.wrote('wordpress_plugin_events'),
  },
  {
    name: 'accounts/[platform]/test (provider call with the account token)', provider: 'social:linkedin', okStatus: 400,
    setup: () => db.set('social_accounts', { id: 'acc-1', company_id: ORG, platform: 'linkedin', is_active: true }),
    invoke: () => call('accounts/[platform]/test', { query: { platform: 'linkedin', user_id: USER } }),
    proceeded: () => tokenStore.getToken.mock.calls.length > 0,
  },
];

describe.each(EPS)('$name', (ep) => {
  const run = async () => { ep.setup?.(); return ep.invoke(); };
  it('mode unset: unchanged and the TPIG ledger/catalogue are never read', async () => {
    const res = await run();
    if (ep.okStatus > 0) expect({ status: res.statusCode, body: res.body }).toMatchObject({ status: ep.okStatus });
    expect(res.body?.error).not.toBe('INTEGRATION_AGREEMENT_REQUIRED');
    expect(ep.proceeded()).toBe(true);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
  });
  it('enforce, no acceptance: refused for exactly this provider; nothing persisted, provider not called', async () => {
    enforce([]);
    const res = await run();
    if (ep.redirect) {
      expect(res.statusCode).toBe(302);
      const u = new URL(String(res.redirectUrl), 'http://x.test');
      expect([u.pathname, u.searchParams.get('code'), u.searchParams.get('provider')]).toEqual(['/integrations', 'INTEGRATION_AGREEMENT_REQUIRED', ep.provider]);
    } else {
      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ error: 'INTEGRATION_AGREEMENT_REQUIRED', provider: ep.provider });
    }
    expect(ep.proceeded()).toBe(false);
    expect(db.writes()).toEqual([]);
  });
  it('enforce, accepted: proceeds (failing control)', async () => {
    enforce([ep.provider]);
    await run();
    expect(ep.proceeded()).toBe(true);
  });
  it('enforce, ledger unreadable: 503 / UNREADABLE code; nothing done', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
    const res = await run();
    if (ep.redirect) expect(new URL(String(res.redirectUrl), 'http://x.test').searchParams.get('code')).toBe('INTEGRATION_AGREEMENT_UNREADABLE');
    else expect([res.statusCode, res.body?.error]).toEqual([503, 'INTEGRATION_AGREEMENT_UNREADABLE']);
    expect(ep.proceeded()).toBe(false);
  });
});

describe('the new catalogue entries resolve to their OWN agreements, none of which exists (closed until counsel text)', () => {
  it('agreement_unavailable for each new provider even with an "accepted" row', async () => {
    const real = jest.requireActual('../../services/tpig/agreementCatalogue').loadAgreementCatalogue();
    for (const key of ['analytics:google_analytics', 'analytics:google_search_console', 'cms:wordpress_plugin']) {
      const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: key }, { catalogue: real, read: ledgerAccepting(CAT, 'all') as never });
      expect([key, d.state, d.allowed]).toEqual([key, 'agreement_unavailable', false]);
    }
  });
});
