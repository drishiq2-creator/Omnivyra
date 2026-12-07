/**
 * E-9 - LinkedIn granted scopes.
 *
 * THE DEFECT: pages/api/auth/linkedin/callback.ts parsed the token response's `scope` with the 'space' shape, but
 * LinkedIn returns the granted scopes COMMA-separated ("r_liteprofile,w_member_social"). The whole string was stored
 * as ONE scope, so every per-scope check on social_accounts.granted_scopes (e.g. "has w_member_social?") missed.
 *
 * NOW: the LinkedIn callback splits on commas AND whitespace, trims, drops empties and dedupes.
 *
 * The callback runs through the real ROUTE-AUTH guard chain (routeAuthHarness); only the DB, identity provider and
 * provider HTTP are fake. normaliseScopes is the REAL one; persistGrantedScopes is captured.
 */
import { seed, invoke, USER_A } from '../helpers/routeAuthHarness';

jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'e9-test-hmac-key' } }));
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
  encryptTokenColumns: () => ({ access_token: 'enc-access', refresh_token: null }),
}));
const mockPersistGrantedScopes = jest.fn(async (..._a: unknown[]) => ({ persisted: true, scope_version_hash: 'h' }));
jest.mock('../../auth/oauthScopePersistence', () => ({
  ...jest.requireActual('../../auth/oauthScopePersistence'),
  persistGrantedScopes: (...a: unknown[]) => mockPersistGrantedScopes(...a),
}));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ saveToken: jest.fn(async () => undefined) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encodeOAuthState } = require('../../auth/oauthState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { normaliseScopes } = require('../../auth/oauthScopePersistence');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const handler = require('../../../pages/api/auth/linkedin/callback').default;

const UCO_A = '11111111-1111-4111-8111-11111111111a';
const tokenScope: { value: string | undefined } = { value: undefined };

const fetchMock = jest.fn(async (input: unknown) => {
  const url = String(input);
  const body = url.includes('/oauth/v2/accessToken')
    ? { access_token: 'provider-at', expires_in: 3600, ...(tokenScope.value === undefined ? {} : { scope: tokenScope.value }) }
    : { sub: 'li-user-1', id: 'li-user-1', name: 'LinkedIn Member', email: 'm@example.test' };
  return { ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) };
});

beforeAll(() => { (global as any).fetch = fetchMock; });
beforeEach(() => {
  seed({
    companies: [{ id: UCO_A, status: 'active', name: 'UUID Company A' }],
    user_company_roles: [{ user_id: USER_A, company_id: UCO_A, role: 'COMPANY_ADMIN', status: 'active' }],
  });
  fetchMock.mockClear();
  mockPersistGrantedScopes.mockClear();
  tokenScope.value = undefined;
});

async function grantedScopesFor(scope: string | undefined): Promise<string[]> {
  tokenScope.value = scope;
  const r = await invoke(handler, { method: 'GET', as: 'A', query: { code: 'auth-code', state: encodeOAuthState({ companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' }) } });
  expect(r.redirect).toMatch(/success=true/);
  expect(mockPersistGrantedScopes).toHaveBeenCalledTimes(1);
  const [input] = mockPersistGrantedScopes.mock.calls[0] as unknown as [{ platform: string; grantedScopes: string[] }];
  expect(input.platform).toBe('linkedin');
  return input.grantedScopes;
}

describe('E-9: the LinkedIn callback stores each granted scope separately', () => {
  it('comma-separated (what LinkedIn returns): "r_liteprofile,w_member_social"', async () => {
    expect(await grantedScopesFor('r_liteprofile,w_member_social')).toEqual(['r_liteprofile', 'w_member_social']);
  });

  it('comma + space: "a, b"', async () => {
    expect(await grantedScopesFor('a, b')).toEqual(['a', 'b']);
  });

  it('CONTROL: space-separated "a b" still parses as before', async () => {
    expect(await grantedScopesFor('a b')).toEqual(['a', 'b']);
  });

  it('CONTROL: no scope on the token response -> the requested set, as before', async () => {
    expect(await grantedScopesFor(undefined)).toEqual(['openid', 'profile', 'email', 'w_member_social']);
  });

  it('messy input: empties dropped, trimmed, deduped', async () => {
    expect(await grantedScopesFor(' a,,b , a  w_member_social,')).toEqual(['a', 'b', 'w_member_social']);
  });
});

describe("normaliseScopes: the other shapes are unchanged", () => {
  it("'space' does not split on commas (X / Reddit)", () => {
    expect(normaliseScopes('a,b c', 'space')).toEqual(['a,b', 'c']);
  });
  it("'comma' (Meta) unchanged", () => {
    expect(normaliseScopes('a, b,c', 'comma')).toEqual(['a', 'b', 'c']);
  });
});
