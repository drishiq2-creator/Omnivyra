/**
 * WP F3 (SH-8 / META-04 / LI-11): granted-scope EVIDENCE. null means UNKNOWN; it is never the requested set,
 * never `[]` ("granted nothing"), and readers say "unknown", never "missing", for it.
 *
 * Before:
 *   - LinkedIn / X stored the REQUESTED scope set when the token response had no `scope`;
 *   - Facebook stored `[]` when the token response had no `scope` (Meta's /me/permissions was never read);
 *   - Instagram skipped the write entirely when no scope was readable, leaving a STALE previous grant;
 *   - YouTube / TikTok / Pinterest never persisted the grant at all;
 *   - readers collapsed null to [] and reported unknown evidence as revoked / insufficient scopes.
 *
 * The callbacks run for real (routeAuthHarness: fake db, identity and provider HTTP), with the REAL
 * oauthScopePersistence writing through the fake ownedDbTable.
 */
import { seed, invoke, rows, USER_A, USER_B } from '../helpers/routeAuthHarness';

export {};

jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'k' } }));
jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
jest.mock('../../services/supabaseAuthService', () => require('../helpers/routeAuthHarness').authModule());
jest.mock('../../security/IdentityResolver', () => require('../helpers/routeAuthHarness').identityModule());
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async () => ({ client_id: 'test-client-id', client_secret: 'test-client-secret', source: 'test' })),
}));
jest.mock('../../auth/getBaseUrl', () => ({ getBaseUrl: () => 'http://localhost:3000' }));
jest.mock('../../auth/getCanonicalOAuthRedirectUri', () => ({
  getCanonicalOAuthRedirectUri: (p: string) => `http://localhost:3000/api/auth/${p}/callback`,
}));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'localhost' }));
jest.mock('../../auth/tokenStore', () => ({
  setToken: jest.fn(async () => undefined),
  encryptTokenColumns: (t: { access_token: string }) => ({ access_token: `enc(${t.access_token})`, refresh_token: null }),
}));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ saveToken: jest.fn(async () => undefined) }));
const mockSync = jest.fn();
jest.mock('../../services/metaDerivedAccountsService', () => ({
  ...jest.requireActual('../../services/metaDerivedAccountsService'),
  syncInstagramAndThreadsFromMeta: (...a: unknown[]) => mockSync(...a),
}));
const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock('axios', () => {
  const m = { post: (...a: unknown[]) => mockAxiosPost(...a), get: (...a: unknown[]) => mockAxiosGet(...a) };
  return { __esModule: true, default: m, ...m };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const { encodeOAuthState } = require('../../auth/oauthState');
const persistence = require('../../auth/oauthScopePersistence');
const { buildCapabilityAggregate } = require('../../services/capabilityAggregationService');
const { buildCapabilityHealthReport } = require('../../services/capabilityHealthService');
const { evaluateMonitoringEligibility } = require('../../services/monitoringEligibilityService');
const api = (p: string) => require(`../../../pages/api/auth/${p}`).default;
/* eslint-enable @typescript-eslint/no-var-requires */

const UCO_A = '11111111-1111-4111-8111-11111111111a';
const UCO_B = '22222222-2222-4222-8222-22222222222b';

/** What the provider says this run. undefined = the field is absent. */
let tokenScope: string | undefined;
/** Meta GET /me/permissions answer: null = the request fails (network). */
let permissions: { status: number; body: unknown } | null;

function providerBody(url: string): { status: number; body: unknown } {
  if (url.includes('/me/permissions')) {
    if (!permissions) throw new Error('network down');
    return permissions;
  }
  if (url.includes('/me/accounts')) return { status: 200, body: { data: [{ id: 'page-1', name: 'Page', access_token: 'page-tok-1' }] } };
  if (url.includes('/page-1?')) return { status: 200, body: { name: 'Page', instagram_business_account: { id: 'ig-1' } } };
  if (url.includes('/ig-1?')) return { status: 200, body: { id: 'ig-1', username: 'ig' } };
  const scope = tokenScope === undefined ? {} : { scope: tokenScope };
  return {
    status: 200,
    body: {
      access_token: 'provider-at',
      expires_in: 3600,
      ...scope,
      id: 'plat-user-1',
      sub: 'plat-user-1',
      name: 'Provider Account',
      username: 'acct',
      data: { access_token: 'provider-at', ...scope, user: { open_id: 'plat-user-1', username: 'acct' } },
      items: [{ id: 'plat-user-1', snippet: { title: 'Provider Channel' } }],
    },
  };
}
const fetchMock = jest.fn(async (input: unknown) => {
  const r = providerBody(String(input));
  return { ok: r.status >= 200 && r.status < 300, status: r.status, statusText: 'x', json: async () => r.body, text: async () => JSON.stringify(r.body) };
});
beforeAll(() => { (global as any).fetch = fetchMock; });

const TENANTS = {
  companies: [
    { id: UCO_A, status: 'active', name: 'UUID Company A' },
    { id: UCO_B, status: 'active', name: 'UUID Company B' },
  ],
  user_company_roles: [
    { user_id: USER_A, company_id: UCO_A, role: 'COMPANY_ADMIN', status: 'active' },
    { user_id: USER_B, company_id: UCO_B, role: 'COMPANY_ADMIN', status: 'active' },
  ],
};

beforeEach(() => {
  seed({ ...TENANTS });
  tokenScope = undefined;
  permissions = { status: 200, body: { id: 'x' } };
  fetchMock.mockClear();
  mockSync.mockReset();
  mockSync.mockImplementation(async () => ({ instagramAccounts: [], threadsAccounts: [] }));
  mockAxiosPost.mockReset();
  mockAxiosGet.mockReset();
  mockAxiosPost.mockImplementation(async () => ({ data: { access_token: 'provider-at', expires_in: 7200, ...(tokenScope === undefined ? {} : { scope: tokenScope }) } }));
  mockAxiosGet.mockImplementation(async () => ({ data: { data: { id: 'plat-user-1', username: 'acct', name: 'Acct' } } }));
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});

const connect = (route: string, as: 'A' | 'B' = 'A', companyId = UCO_A, userId = USER_A) => invoke(api(route), {
  method: 'GET', as, query: { code: 'auth-code', state: encodeOAuthState({ companyId, userId, returnTo: '/social-platforms' }) },
});
const accountsFor = (platform: string) => rows('social_accounts').filter((r) => r.platform === platform);
/** Scenario exists: the callback completed and created/updated exactly one row for this tenant. */
function onlyRow(platform: string, companyId = UCO_A) {
  const mine = accountsFor(platform).filter((r) => r.company_id === companyId);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toHaveProperty('granted_scopes_recorded_at');
  return mine[0];
}

describe('F3 persistence: null is UNKNOWN', () => {
  it('1. persistGrantedScopes({grantedScopes:null}) writes granted_scopes null + hash null + recorded_at', async () => {
    seed({ ...TENANTS, social_accounts: [{ id: 'sa-1', company_id: UCO_A, user_id: USER_A, platform: 'x', granted_scopes: ['old'], scope_version_hash: 'h-old' }] });
    const out = await persistence.persistGrantedScopes({ socialAccountId: 'sa-1', platform: 'x', grantedScopes: null });
    expect(out).toEqual({ persisted: true, scope_version_hash: null });
    const [r] = rows('social_accounts');
    expect(r.granted_scopes).toBeNull();
    expect(r.scope_version_hash).toBeNull();
    expect(typeof r.granted_scopes_recorded_at).toBe('string');
  });
  it('1 control: a real list is stored sorted with a hash', async () => {
    seed({ ...TENANTS, social_accounts: [{ id: 'sa-1', company_id: UCO_A, user_id: USER_A, platform: 'x' }] });
    const out = await persistence.persistGrantedScopes({ socialAccountId: 'sa-1', platform: 'x', grantedScopes: ['tweet.read', 'users.read'] });
    expect(out.persisted).toBe(true);
    expect(typeof out.scope_version_hash).toBe('string');
    expect(rows('social_accounts')[0].granted_scopes).toEqual(['tweet.read', 'users.read']);
  });
});

describe('F3 callbacks: an absent scope is UNKNOWN, never the requested set', () => {
  it('2. LinkedIn without scope -> null (not the requested openid/profile/email/w_member_social)', async () => {
    const r = await connect('linkedin/callback');
    expect(r.redirect).not.toMatch(/error/);
    expect(onlyRow('linkedin').granted_scopes).toBeNull();
  });
  it('3. control: LinkedIn scope "openid profile" -> [openid, profile]', async () => {
    tokenScope = 'openid profile';
    await connect('linkedin/callback');
    expect(onlyRow('linkedin').granted_scopes).toEqual(['openid', 'profile']);
  });
  it('4. X without scope -> null; control with scope -> that scope', async () => {
    await connect('x/callback');
    expect(onlyRow('x').granted_scopes).toBeNull();
    tokenScope = 'tweet.read users.read';
    await connect('x/callback');
    expect(onlyRow('x').granted_scopes).toEqual(['tweet.read', 'users.read']);
  });
});

describe('F3 Meta: /me/permissions is the evidence', () => {
  it('5. Facebook: granted permissions only (declined dropped)', async () => {
    permissions = { status: 200, body: { data: [
      { permission: 'pages_show_list', status: 'granted' },
      { permission: 'pages_manage_posts', status: 'declined' },
    ] } };
    tokenScope = 'pages_show_list,pages_manage_posts';
    await connect('facebook/callback');
    expect(onlyRow('facebook').granted_scopes).toEqual(['pages_show_list']);
    const call = fetchMock.mock.calls.find((c) => String(c[0]).includes('/me/permissions'));
    expect(call).toBeDefined();
    expect(String(call![0])).not.toContain('provider-at'); // the token travels in the header, not the URL
  });
  it('6. Facebook: /me/permissions 500 and no token scope -> null (not [])', async () => {
    permissions = { status: 500, body: { error: { message: 'graph down' } } };
    await connect('facebook/callback');
    expect(onlyRow('facebook').granted_scopes).toBeNull();
  });
  it('6b. Facebook: /me/permissions network failure, token scope present -> the token scope (fallback)', async () => {
    permissions = null;
    tokenScope = 'pages_show_list,pages_read_engagement';
    await connect('facebook/callback');
    expect(onlyRow('facebook').granted_scopes).toEqual(['pages_read_engagement', 'pages_show_list']);
  });
  it('6c. Facebook: a 200 that is not a permissions list is unreadable -> null', async () => {
    permissions = { status: 200, body: { data: 'nope' } };
    await connect('facebook/callback');
    expect(onlyRow('facebook').granted_scopes).toBeNull();
  });
  it('7. Instagram: permissions unreadable and no token scope -> the derived row is overwritten with null (stale grant gone)', async () => {
    seed({ ...TENANTS, social_accounts: [
      { id: 'sa-ig-A', company_id: UCO_A, user_id: USER_A, platform: 'instagram', platform_user_id: 'ig-1', is_active: true, granted_scopes: ['stale_scope'], updated_at: '2026-01-01T00:00:00Z' },
    ] });
    mockSync.mockImplementation(async () => ({ instagramAccounts: [{ id: 'ig-1', username: 'ig' }], threadsAccounts: [] }));
    permissions = { status: 403, body: {} };
    const r = await connect('instagram/callback');
    expect(r.redirect).not.toMatch(/error=/);
    const ig = rows('social_accounts').find((x) => x.id === 'sa-ig-A');
    expect(ig!.granted_scopes).toBeNull();
    expect(typeof ig!.granted_scopes_recorded_at).toBe('string');
  });
  it('7 control: Instagram with readable permissions writes them', async () => {
    seed({ ...TENANTS, social_accounts: [
      { id: 'sa-ig-A', company_id: UCO_A, user_id: USER_A, platform: 'instagram', platform_user_id: 'ig-1', is_active: true, granted_scopes: ['stale_scope'], updated_at: '2026-01-01T00:00:00Z' },
    ] });
    mockSync.mockImplementation(async () => ({ instagramAccounts: [{ id: 'ig-1', username: 'ig' }], threadsAccounts: [] }));
    permissions = { status: 200, body: { data: [{ permission: 'instagram_basic', status: 'granted' }] } };
    await connect('instagram/callback');
    expect(rows('social_accounts').find((x) => x.id === 'sa-ig-A')!.granted_scopes).toEqual(['instagram_basic']);
  });
});

describe('F3 YouTube / TikTok / Pinterest now persist the grant', () => {
  it('8a. YouTube scope -> persisted; without scope -> null', async () => {
    tokenScope = 'openid https://www.googleapis.com/auth/youtube.upload';
    await connect('youtube/callback');
    expect(onlyRow('youtube').granted_scopes).toEqual(['https://www.googleapis.com/auth/youtube.upload', 'openid']);
    tokenScope = undefined;
    await connect('youtube/callback');
    expect(onlyRow('youtube').granted_scopes).toBeNull();
  });
  it('8b. TikTok data.scope "user.info.basic,video.list" -> 2 scopes; without -> null', async () => {
    tokenScope = 'user.info.basic,video.list';
    await connect('tiktok/callback');
    expect(onlyRow('tiktok').granted_scopes).toEqual(['user.info.basic', 'video.list']);
    tokenScope = undefined;
    await connect('tiktok/callback');
    expect(onlyRow('tiktok').granted_scopes).toBeNull();
  });
  it('8c. Pinterest scope "boards:read,pins:read" -> 2 scopes; without -> null', async () => {
    tokenScope = 'boards:read,pins:read';
    await connect('pinterest/callback');
    expect(onlyRow('pinterest').granted_scopes).toEqual(['boards:read', 'pins:read']);
    tokenScope = undefined;
    await connect('pinterest/callback');
    expect(onlyRow('pinterest').granted_scopes).toBeNull();
  });
});

describe('F3 readers: unknown is reported as unknown, never as missing (still fail closed)', () => {
  const NOW = new Date().toISOString();
  const seedListen = (granted: string[] | null, companyB: string[] | null = ['tweet.read']) => seed({
    ...TENANTS,
    social_accounts: [
      { id: 'sa-x-A', company_id: UCO_A, platform: 'x', is_active: true, granted_scopes: granted },
      { id: 'sa-x-B', company_id: UCO_B, platform: 'x', is_active: true, granted_scopes: companyB },
    ],
    integration_capabilities: [
      { id: 'cap-A', organization_id: UCO_A, platform: 'x', capability: 'listen', enabled: true, status: 'active', granted_at: NOW, consent_record_id: 'cr-A' },
      { id: 'cap-B', organization_id: UCO_B, platform: 'x', capability: 'listen', enabled: true, status: 'active', granted_at: NOW, consent_record_id: 'cr-B' },
    ],
    consent_records: [], listening_sources: [],
  });
  const codes = (report: any) => report.findings.map((f: any) => f.code);
  // social_accounts.platform 'x' is normalised to 'twitter' by the aggregator (constants/platforms PLATFORM_ALIASES).

  it('9. granted_scopes null + listen enabled -> scope_evidence_unknown (not revoked_scope_warning); eligibility scope_unknown', async () => {
    seedListen(null);
    const agg = await buildCapabilityAggregate(UCO_A);
    const x = agg.platforms.find((p: any) => p.platform === 'twitter');
    expect(x.is_connected).toBe(true);
    expect(x.granted_scopes_known).toBe(false);
    expect(codes(buildCapabilityHealthReport(agg))).toContain('scope_evidence_unknown');
    expect(codes(buildCapabilityHealthReport(agg))).not.toContain('revoked_scope_warning');
    const d = evaluateMonitoringEligibility(agg, 'twitter');
    expect(d.eligible).toBe(false); // still fail closed
    expect(d.blockers.map((b: any) => b.code)).toContain('scope_unknown');
    expect(d.blockers.map((b: any) => b.code)).not.toContain('scope_insufficient');
  });
  it('9 control: a KNOWN grant missing tweet.read is still revoked_scope_warning / scope_insufficient', async () => {
    seedListen(['users.read']);
    const agg = await buildCapabilityAggregate(UCO_A);
    expect(agg.platforms.find((p: any) => p.platform === 'twitter').granted_scopes_known).toBe(true);
    expect(codes(buildCapabilityHealthReport(agg))).toContain('revoked_scope_warning');
    expect(evaluateMonitoringEligibility(agg, 'twitter').blockers.map((b: any) => b.code)).toContain('scope_insufficient');
  });
  it('9 control: a known sufficient grant -> neither finding', async () => {
    seedListen(['tweet.read']);
    const agg = await buildCapabilityAggregate(UCO_A);
    const c = codes(buildCapabilityHealthReport(agg));
    expect(c).not.toContain('revoked_scope_warning');
    expect(c).not.toContain('scope_evidence_unknown');
  });
  it('aggregate: unknown grant -> monitoring_blockers scope_unknown, scope_sufficiency unknown, not counted as revoked', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { deriveSourceLifecycleState } = require('../../services/monitoringEligibilityService');
    seedListen(null);
    const agg = await buildCapabilityAggregate(UCO_A);
    const x = agg.platforms.find((p: any) => p.platform === 'twitter');
    expect(x.monitoring_blockers).toContain('scope_unknown:tweet.read');
    expect(x.monitoring_blockers.some((b: string) => b.startsWith('scope_insufficient'))).toBe(false);
    expect(x.readiness_snapshot.scope_sufficiency).toBe('unknown');
    expect(agg.health.revoked_scope_warnings).toBe(0);
    expect(agg.health.scope_evidence_unknown_warnings).toBe(1);
    expect(deriveSourceLifecycleState(x)).toBe('scope_upgrade_required'); // reconnect records the grant
  });
  it('aggregate control: KNOWN grant missing tweet.read -> scope_insufficient, insufficient, counted as revoked', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { deriveSourceLifecycleState } = require('../../services/monitoringEligibilityService');
    seedListen(['users.read']);
    const agg = await buildCapabilityAggregate(UCO_A);
    const x = agg.platforms.find((p: any) => p.platform === 'twitter');
    expect(x.monitoring_blockers).toContain('scope_insufficient:tweet.read');
    expect(x.readiness_snapshot.scope_sufficiency).toBe('insufficient');
    expect(agg.health.revoked_scope_warnings).toBe(1);
    expect(deriveSourceLifecycleState(x)).toBe('scope_upgrade_required');
  });
  it('orchestration: an unknown grant blocks as scope_blocked (not mislabelled source/consent); control: known-missing too', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { evaluateOrchestrationDecision } = require('../../services/monitoringOrchestrationService');
    const configuration = { mode: 'scheduled', platforms: ['twitter'], cooldown_minutes: 0, last_run_at: null, daily_run_ceiling: 10 };
    seedListen(null);
    const unknown = await evaluateOrchestrationDecision({ organizationId: UCO_A, configuration });
    expect(unknown).toMatchObject({ action: 'block', reason: 'scope_blocked' });
    seedListen(['users.read']);
    const missing = await evaluateOrchestrationDecision({ organizationId: UCO_A, configuration });
    expect(missing).toMatchObject({ action: 'block', reason: 'scope_blocked' });
  });
  it('REGRESSION GUARD (tenant, readers; passes on main by design): A\'s aggregate is built only from A\'s rows', async () => {
    seedListen([], ['tweet.read']);
    const a = (await buildCapabilityAggregate(UCO_A)).platforms.find((p: any) => p.platform === 'twitter');
    const b = (await buildCapabilityAggregate(UCO_B)).platforms.find((p: any) => p.platform === 'twitter');
    expect(a.is_connected).toBe(true); // scenario exists for both tenants
    expect(b.is_connected).toBe(true);
    expect(a.granted_scopes).toEqual([]);
    expect(b.granted_scopes).toEqual(['tweet.read']);
    expect(a.monitoring_ready).toBe(false);
  });
});

describe('F3 tenant isolation of the writes', () => {
  const twoTenantsSameMetaUser = () => seed({ ...TENANTS, social_accounts: [
    { id: 'sa-ig-A', company_id: UCO_A, user_id: USER_A, platform: 'instagram', platform_user_id: 'ig-1', is_active: true, granted_scopes: ['a-old'], updated_at: '2026-01-01T00:00:00Z' },
    { id: 'sa-ig-B', company_id: UCO_B, user_id: USER_A, platform: 'instagram', platform_user_id: 'ig-1', is_active: true, granted_scopes: ['b-old'], updated_at: '2026-06-01T00:00:00Z' },
  ] });
  const byId = (id: string) => rows('social_accounts').find((r) => r.id === id)!;

  it('10. REGRESSION GUARD (tenant; passes on main by design): persistGrantedScopesByPlatformUser(companyId A) updates only A\'s row; paired B', async () => {
    twoTenantsSameMetaUser();
    await persistence.persistGrantedScopesByPlatformUser({ userId: USER_A, companyId: UCO_A, platform: 'instagram', platformUserId: 'ig-1', grantedScopes: ['a-new'] });
    expect(byId('sa-ig-A').granted_scopes).toEqual(['a-new']);
    expect(byId('sa-ig-B').granted_scopes).toEqual(['b-old']);
    twoTenantsSameMetaUser();
    await persistence.persistGrantedScopesByPlatformUser({ userId: USER_A, companyId: UCO_B, platform: 'instagram', platformUserId: 'ig-1', grantedScopes: ['x'] });
    expect(byId('sa-ig-B').granted_scopes).toEqual(['x']);
    expect(byId('sa-ig-A').granted_scopes).toEqual(['a-old']);
  });
  it('11. REGRESSION GUARD (tenant; passes on main by design): a company-A LinkedIn callback never writes company B\'s row or grant', async () => {
    seed({ ...TENANTS, social_accounts: [
      { id: 'sa-li-B', company_id: UCO_B, user_id: USER_B, platform: 'linkedin', platform_user_id: 'plat-user-1', is_active: true, granted_scopes: ['b-scope'] },
    ] });
    tokenScope = 'openid profile';
    await connect('linkedin/callback');
    const a = onlyRow('linkedin', UCO_A);
    expect(a.id).not.toBe('sa-li-B');
    expect(a.granted_scopes).toEqual(['openid', 'profile']);
    expect(byId('sa-li-B')).toMatchObject({ company_id: UCO_B, user_id: USER_B, granted_scopes: ['b-scope'] });
  });
});
