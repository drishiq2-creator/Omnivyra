/**
 * 3E matrix (CT 12-12): the Facebook callback persisted `longLivedData.scope ?? tokenData.scope`, but Meta's exchange
 * responses carry no `scope`, so granted_scopes was written EMPTY (a false "nothing granted"). Pinned here:
 *   - the granted set comes from Graph GET /me/permissions (token in the Authorization header, never in the URL);
 *   - a failed permissions read writes NOTHING (the previous value stays), unless the exchange itself carried a scope;
 *   - the connect itself never fails because the permissions read failed.
 * Only the database, identity and Graph HTTP are fake (same harness as metaTokenLifecycleG01.test.ts).
 */
import { seed, invoke, USER_A } from '../helpers/routeAuthHarness';

jest.mock('../../../lib/security/safeFetch', () => ({
  ...jest.requireActual('../../../lib/security/safeFetch'),
  safeFetch: (url: string, init?: RequestInit) => (global as any).fetch(url, init),
}));
jest.mock('@/config', () => ({
  config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'fb-granted-scopes-test-key' },
  getValidatedConfig: () => ({}),
}));
jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
jest.mock('../../services/supabaseAuthService', () => require('../helpers/routeAuthHarness').authModule());
jest.mock('../../security/IdentityResolver', () => require('../helpers/routeAuthHarness').identityModule());
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async () => ({ client_id: 'cid', client_secret: 'csec', source: 'test' })),
}));
jest.mock('../../auth/getBaseUrl', () => ({ getBaseUrl: () => 'https://www.omnivyra.com' }));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'www.omnivyra.com' }));
const mockPersist = jest.fn(async (..._a: unknown[]) => ({ persisted: true, scope_version_hash: 'h' }));
jest.mock('../../auth/oauthScopePersistence', () => ({
  ...jest.requireActual('../../auth/oauthScopePersistence'),
  persistGrantedScopes: (...a: unknown[]) => mockPersist(...a),
}));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../auth/tokenStore', () => ({
  setToken: jest.fn(async () => undefined),
  encryptTokenColumns: (t: { access_token: string }) => ({ access_token: `enc(${t.access_token})`, refresh_token: null }),
}));
jest.mock('../../services/metaDerivedAccountsService', () => {
  const actual = jest.requireActual('../../services/metaDerivedAccountsService');
  return { ...actual, syncInstagramAndThreadsFromMeta: jest.fn(async () => ({ instagramAccounts: [], threadsAccounts: [] })) };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encodeOAuthState } = require('../../auth/oauthState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const handler = require('../../../pages/api/auth/facebook/callback').default;

const UCO_A = '11111111-1111-4111-8111-11111111111a';
const LONG = 'LONG-USER-TOKEN-SECRET';
const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

let exchangeScope: string | undefined;
let permissions: { status: number; body: unknown };
const permissionCalls: Array<{ url: string; init?: RequestInit }> = [];
const fetchMock = jest.fn(async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/me/permissions')) {
    permissionCalls.push({ url, init });
    return permissions.status === 200 ? okJson(permissions.body) : { ok: false, status: permissions.status, json: async () => permissions.body, text: async () => '' };
  }
  if (url.includes('fb_exchange_token')) return okJson({ access_token: LONG, expires_in: 5184000, ...(exchangeScope ? { scope: exchangeScope } : {}) });
  if (url.includes('oauth/access_token')) return okJson({ access_token: 'SHORT-USER-TOKEN-SECRET', expires_in: 3600 });
  if (url.includes('/me/accounts')) return okJson({ data: [{ id: 'page-aaa-111', name: 'Acme Page', access_token: 'PAGE-TOKEN-SECRET-A' }] });
  return okJson({ id: 'fb-user-7788', name: 'Facebook Person' });
});
const realFetch = (global as any).fetch;
beforeAll(() => { (global as any).fetch = fetchMock; });
afterAll(() => { (global as any).fetch = realFetch; });

beforeEach(() => {
  seed({
    companies: [{ id: UCO_A, status: 'active', name: 'Company A' }],
    user_company_roles: [{ user_id: USER_A, company_id: UCO_A, role: 'COMPANY_ADMIN', status: 'active' }],
  });
  exchangeScope = undefined;
  permissions = { status: 200, body: { data: [
    { permission: 'pages_show_list', status: 'granted' },
    { permission: 'pages_manage_posts', status: 'granted' },
    { permission: 'pages_read_engagement', status: 'declined' },
    { permission: 'public_profile', status: 'granted' },
  ] } };
  permissionCalls.length = 0;
  fetchMock.mockClear();
  mockPersist.mockClear();
});

const connect = () => invoke(handler, {
  method: 'GET', as: 'A',
  query: { code: 'auth-code', state: encodeOAuthState({ companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' }) },
});
const facebookPersists = () => mockPersist.mock.calls.map((c) => c[0] as { platform: string; grantedScopes: string[] }).filter((a) => a.platform === 'facebook');

describe('Facebook callback: granted scopes come from GET /me/permissions', () => {
  it('the granted (not declined) permissions are persisted, although the exchange carried no scope', async () => {
    const res = await connect();
    expect(res.redirect).toMatch(/success=true/);   // the scenario exists: a real, successful connect
    expect(facebookPersists()).toEqual([expect.objectContaining({ platform: 'facebook', grantedScopes: ['pages_manage_posts', 'pages_show_list', 'public_profile'] })]);
  });

  it('the permissions read uses the long-lived token in the Authorization header, never in the URL', async () => {
    await connect();
    expect(permissionCalls).toHaveLength(1);
    expect(permissionCalls[0].url).not.toContain(LONG);
    expect(permissionCalls[0].url).not.toMatch(/access_token=/);
    expect((permissionCalls[0].init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${LONG}`);
  });

  it('CRITICAL: a failed permissions read writes NOTHING (never an empty "nothing granted"), and the connect still succeeds', async () => {
    permissions = { status: 400, body: { error: { code: 190 } } };
    const res = await connect();
    expect(facebookPersists()).toEqual([]);
    expect(res.redirect).toMatch(/success=true/);   // the connect itself is not failed by the scope read (G01's assertion)
  });

  it('a malformed or empty permissions body is a failed read too: nothing written', async () => {
    permissions = { status: 200, body: { data: [] } };
    await connect();
    expect(facebookPersists()).toEqual([]);
  });

  it('CONTROL: if the read fails but the exchange DID carry a scope, that scope is persisted (the old source still counts)', async () => {
    permissions = { status: 500, body: {} };
    exchangeScope = 'pages_show_list,public_profile';
    await connect();
    expect(facebookPersists()).toEqual([expect.objectContaining({ grantedScopes: ['pages_show_list', 'public_profile'] })]);
  });
});
