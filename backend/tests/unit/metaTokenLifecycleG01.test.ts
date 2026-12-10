/**
 * G-01 / G-16: Meta connections "expired" on day 60 by our own label.
 *
 * The callbacks stored the never-expiring Page token with the USER token's 60-day
 * expiry; Meta rows have no refresh token, so on day 60 the derivation wrote
 * PROVIDER_REAUTH_REQUIRED and every use stopped. Separately, a real revocation
 * (Graph HTTP 400 + error.code 190/102) was classified as a server/provider error,
 * so it was never detected as an auth failure.
 *
 * Pinned here:
 *   - a Page token from a long-lived user token is stored with NO expiry, and a
 *     reconnect clears an old past timestamp;
 *   - a failed long-lived exchange is refused (no row written), never stored as
 *     the short-lived token;
 *   - with no Page resolved the (inactive) row keeps the user token's real expiry;
 *   - Graph 190/102 is an auth failure in the probe, ingestion and publish paths;
 *   - nothing logs a token value.
 * Only the database, identity and Graph HTTP are fake. All values are fixtures.
 */
import { seed, invoke, rows, USER_A } from '../helpers/routeAuthHarness';

// Native base gates 12-10: the long-lived Meta exchange now defaults to safeFetch (POST, credentials in the body).
// Route safeFetch to this suite's global fetch stub so one stub answers every Graph call, and no real request is made.
jest.mock('../../../lib/security/safeFetch', () => ({
  ...jest.requireActual('../../../lib/security/safeFetch'),
  safeFetch: (url: string, init?: RequestInit) => (global as any).fetch(url, init),
}));
jest.mock('@/config', () => ({
  config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'meta-token-lifecycle-test-key' },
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
const mockLogOAuth = jest.fn();
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: (...a: unknown[]) => mockLogOAuth(...a), safeHost: () => 'www.omnivyra.com' }));
jest.mock('../../auth/oauthScopePersistence', () => ({ normaliseScopes: () => [], persistGrantedScopes: jest.fn(async () => undefined) }));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
const mockSetToken = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../auth/tokenStore', () => ({
  setToken: (...a: unknown[]) => mockSetToken(...a),
  encryptTokenColumns: (t: { access_token: string }) => ({ access_token: `enc(${t.access_token})`, refresh_token: null }),
}));
const mockSync = jest.fn(async (..._a: unknown[]) => ({ instagramAccounts: [], threadsAccounts: [] }));
jest.mock('../../services/metaDerivedAccountsService', () => {
  const actual = jest.requireActual('../../services/metaDerivedAccountsService');
  return { ...actual, syncInstagramAndThreadsFromMeta: (...a: unknown[]) => mockSync(...a) };
});

import {
  exchangeForLongLivedMetaUserToken,
  metaPageTokenExpiresAt,
  isMetaAuthErrorBody,
  META_LONG_LIVED_USER_TOKEN_DEFAULT_SECONDS,
} from '../../auth/metaLongLivedToken';
import { providerErrorFromResponse, isAuthFailure } from '../../services/engagement/providerRequestError';
import { probeOne } from '../../services/integrations/healthProbeService';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encodeOAuthState } = require('../../auth/oauthState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const handler = require('../../../pages/api/auth/facebook/callback').default;

const UCO_A = '11111111-1111-4111-8111-11111111111a';
const FB_USER_ID = 'fb-user-7788';
const PAGE_A = { id: 'page-aaa-111', name: 'Acme Page', access_token: 'PAGE-TOKEN-SECRET-A' };

const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
let longLivedFails = false;
let pages: unknown[] = [PAGE_A];
const fetchMock = jest.fn(async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (String(init?.body ?? '').includes('fb_exchange_token')) {
    if (longLivedFails) return { ok: false, status: 400, json: async () => ({ error: { code: 100 } }), text: async () => '' } as any;
    return okJson({ access_token: 'LONG-USER-TOKEN-SECRET', expires_in: 5184000, scope: 'pages_show_list' }) as any;
  }
  if (url.includes('oauth/access_token')) return okJson({ access_token: 'SHORT-USER-TOKEN-SECRET', expires_in: 3600 }) as any;
  if (url.includes('/me/accounts')) return okJson({ data: pages }) as any;
  return okJson({ id: FB_USER_ID, name: 'Facebook Person' }) as any;
});
const realFetch = (global as any).fetch;
beforeAll(() => { (global as any).fetch = fetchMock; });
afterAll(() => { (global as any).fetch = realFetch; });

const TENANTS = {
  companies: [{ id: UCO_A, status: 'active', name: 'Company A' }],
  user_company_roles: [{ user_id: USER_A, company_id: UCO_A, role: 'COMPANY_ADMIN', status: 'active' }],
};

beforeEach(() => {
  seed({ ...TENANTS });
  longLivedFails = false;
  pages = [PAGE_A];
  fetchMock.mockClear();
  mockSetToken.mockClear();
  mockSync.mockClear();
  mockLogOAuth.mockClear();
});

const connect = () => invoke(handler, {
  method: 'GET',
  as: 'A',
  query: { code: 'auth-code', state: encodeOAuthState({ companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' }) },
});
const facebookRows = () => rows('social_accounts').filter((r) => r.platform === 'facebook');

describe('Facebook callback: Page token expiry', () => {
  it('CRITICAL: the Page token is stored with NO expiry (it does not expire at Meta)', async () => {
    const r = await connect();
    expect(r.redirect).toMatch(/success=true/);
    const row = facebookRows()[0];
    expect(row.page_access_token).toBe(`enc(${PAGE_A.access_token})`);
    expect(row.token_expires_at).toBeNull();
    const stored = (mockSetToken.mock.calls[0] as unknown[])[1] as { access_token: string; expires_at?: string };
    expect(stored.access_token).toBe(PAGE_A.access_token);
    expect(stored.expires_at).toBeUndefined();
  });

  it('CRITICAL: a reconnect clears an old past expiry stamp on the existing row', async () => {
    seed({
      ...TENANTS,
      social_accounts: [{
        id: 'sa-old', user_id: USER_A, company_id: UCO_A, platform: 'facebook', platform_user_id: FB_USER_ID,
        linked_page_id: PAGE_A.id, page_access_token: 'enc(old)', is_active: true, token_expires_at: '2026-07-01T00:00:00.000Z',
      }],
    });
    await connect();
    const row = facebookRows().find((x) => x.id === 'sa-old')!;
    expect(row.token_expires_at).toBeNull();
  });

  it('CONTROL: with no Page resolved the (inactive) row keeps the USER token and its real expiry', async () => {
    pages = [];
    await connect();
    const row = facebookRows()[0];
    expect(row.is_active).toBe(false);
    expect(typeof row.token_expires_at).toBe('string');
    expect(new Date(row.token_expires_at).getTime()).toBeGreaterThan(Date.now() + 50 * 24 * 3600 * 1000);
  });

  it('the derivation is told the Page tokens come from a long-lived user token', async () => {
    await connect();
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect((mockSync.mock.calls[0] as any[])[0]).toMatchObject({ pageTokensFromLongLivedUserToken: true, accessToken: 'LONG-USER-TOKEN-SECRET' });
  });

  it('CRITICAL: a failed long-lived exchange is refused; nothing is stored (never the short-lived token)', async () => {
    longLivedFails = true;
    const r = await connect();
    expect(r.redirect).toMatch(/error=/);
    expect(r.redirect).not.toMatch(/success=true/);
    expect(facebookRows()).toHaveLength(0);
    expect(mockSetToken).not.toHaveBeenCalled();
    const detail = JSON.stringify(mockLogOAuth.mock.calls);
    expect(detail).toContain('long_lived_exchange_failed');
  });

  it('no token value reaches the OAuth telemetry', async () => {
    await connect();
    longLivedFails = true;
    await connect();
    const logged = JSON.stringify(mockLogOAuth.mock.calls);
    for (const secret of ['PAGE-TOKEN-SECRET-A', 'LONG-USER-TOKEN-SECRET', 'SHORT-USER-TOKEN-SECRET', 'csec']) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('exchangeForLongLivedMetaUserToken', () => {
  const creds = { client_id: 'cid', client_secret: 'csec' };
  const resp = (ok: boolean, status: number, body: unknown) => async () => ({ ok, status, json: async () => body });
  it('returns the long-lived token and its expiry', async () => {
    const r = await exchangeForLongLivedMetaUserToken('s', creds, resp(true, 200, { access_token: 'L', expires_in: 100 }), () => 0);
    expect(r).toEqual({ ok: true, accessToken: 'L', expiresAt: new Date(100_000).toISOString(), scope: null });
  });
  it('a missing expires_in falls back to the documented ~60 days', async () => {
    const r = await exchangeForLongLivedMetaUserToken('s', creds, resp(true, 200, { access_token: 'L' }), () => 0);
    expect(r).toMatchObject({ ok: true, expiresAt: new Date(META_LONG_LIVED_USER_TOKEN_DEFAULT_SECONDS * 1000).toISOString() });
  });
  it('fails honestly: HTTP error, no token in the body, or a network error', async () => {
    expect(await exchangeForLongLivedMetaUserToken('s', creds, resp(false, 400, {}))).toEqual({ ok: false, httpStatus: 400 });
    expect(await exchangeForLongLivedMetaUserToken('s', creds, resp(true, 200, { expires_in: 5 }))).toEqual({ ok: false, httpStatus: 200 });
    expect(await exchangeForLongLivedMetaUserToken('s', creds, async () => { throw new Error('net'); })).toEqual({ ok: false, httpStatus: null });
  });
  it('metaPageTokenExpiresAt: none from a long-lived user token, the user expiry otherwise', () => {
    expect(metaPageTokenExpiresAt({ derivedFromLongLivedUserToken: true, userTokenExpiresAt: 'x' })).toBeNull();
    expect(metaPageTokenExpiresAt({ derivedFromLongLivedUserToken: false, userTokenExpiresAt: 'x' })).toBe('x');
  });
});

describe('G-16: Graph 190/102 is an auth failure everywhere', () => {
  it('isMetaAuthErrorBody', () => {
    expect(isMetaAuthErrorBody({ error: { code: 190 } })).toBe(true);
    expect(isMetaAuthErrorBody({ error: { code: 102 } })).toBe(true);
    expect(isMetaAuthErrorBody({ error: { code: 100 } })).toBe(false);
    expect(isMetaAuthErrorBody(null)).toBe(false);
  });

  const response = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
  it('ingestion: a Graph 400 with code 190 is kind=auth with the real code (was "[object Object]")', async () => {
    const e = await providerErrorFromResponse(response(400, { error: { code: 190, message: 'Session has expired' } }), { provider: 'facebook', endpointCategory: 'comments' });
    expect(e.kind).toBe('auth');
    expect(isAuthFailure(e)).toBe(true);
    expect(e.providerCode).toBe('190');
  });
  it('CONTROL: a Graph 400 with a non-auth code stays a provider failure; other shapes are unchanged', async () => {
    const e = await providerErrorFromResponse(response(400, { error: { code: 100, message: 'bad param' } }), { provider: 'facebook', endpointCategory: 'comments' });
    expect(e.kind).toBe('provider');
    expect(e.providerCode).toBe('100');
    const li = await providerErrorFromResponse(response(401, { serviceErrorCode: 65600, message: 'Invalid access token' }), { provider: 'linkedin', endpointCategory: 'comments' });
    expect(li.kind).toBe('auth');
    expect(li.providerCode).toBe('65600');
  });

  it('health probe: Graph 400 + 190 → unauthorised; 400 + 100 → server_error; LinkedIn 401 → unauthorised', async () => {
    const answer = (status: number, body: unknown) => { (global as any).fetch = jest.fn(async () => ({ ok: status < 300, status, json: async () => body })); };
    answer(400, { error: { code: 190 } });
    expect((await probeOne('facebook', 't')).status).toBe('unauthorised');
    answer(400, { error: { code: 190 } });
    expect((await probeOne('instagram', 't')).status).toBe('unauthorised');
    answer(400, { error: { code: 100 } });
    expect((await probeOne('facebook', 't')).status).toBe('server_error');
    answer(401, {});
    expect((await probeOne('linkedin', 't')).status).toBe('unauthorised');
    (global as any).fetch = fetchMock;
  });

  it('publish: a Graph 190 is FACEBOOK_UNAUTHORIZED (reconnect), not "Invalid post content"', async () => {
    jest.resetModules();
    jest.doMock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
    const get = jest.fn(async () => ({ data: { data: [{ id: '111', access_token: 'p' }] } }));
    const post = jest.fn(async () => { throw { response: { status: 400, data: { error: { code: 190, message: 'Error validating access token' } } } }; });
    jest.doMock('axios', () => ({ __esModule: true, default: { get, post } }));
    const { publishToFacebook } = await import('../../adapters/facebookAdapter');
    const r = await publishToFacebook({ id: 'p1', platform: 'facebook', content: 'Hello' } as any, { id: 'a1', platform: 'facebook', platform_user_id: '111' } as any, { access_token: 'p' } as any);
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('FACEBOOK_UNAUTHORIZED');
    expect(r.error?.message).not.toMatch(/Invalid post content/);
  });
});
