/**
 * G1 (YouTube capability matrix, CT 2026-12-12): the YouTube OAuth callback never recorded the scopes Google GRANTED
 * (social_accounts.granted_scopes stayed NULL - the prod row reads "scopes NULL"), unlike the Facebook / Instagram /
 * LinkedIn / X callbacks. It now calls persistGrantedScopes with the granted list, after the token is saved.
 * Drives the REAL callback handler; identity, state, credentials, the database, the token store and `fetch` are doubled.
 */
const mockPersist = jest.fn(async (_i: unknown) => ({ persisted: true, scope_version_hash: 'h' }));
const mockSetToken = jest.fn(async (_id: string, _t: unknown) => undefined);
const mockInserts: unknown[] = [];
const mockUpdates: unknown[] = [];
let mockExisting: { id: string } | null = null;
let mockTokenScope: string | undefined;
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'test', OAUTH_STATE_HMAC_KEY: 'g1-test' } }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../auth/oauthState', () => ({
  decodeOAuthState: jest.fn(() => ({ valid: true, companyId: '11111111-1111-4111-8111-111111111111', userId: '33333333-3333-4333-8333-333333333333', returnTo: '/social-platforms' })),
}));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: jest.fn(async () => ({ client_id: 'cid', client_secret: 'csec' })) }));
jest.mock('../../security/TenantGuard', () => ({ assertTenantAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../auth/getBaseUrl', () => ({ getBaseUrl: () => 'http://localhost:3000' }));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'localhost' }));
jest.mock('../../services/platformTokenService', () => ({ saveToken: jest.fn(async () => undefined) }));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../services/tpig/integrationGate', () => ({
  appendQuery: (b: string, p: Record<string, string>) => `${b}?${new URLSearchParams(p).toString()}`,
  redirectIfNoIntegrationAgreement: jest.fn(async () => false),   // TPIG mode off in prod (CT read): no refusal
}));
jest.mock('../../auth/tokenStore', () => ({
  setToken: (id: string, t: unknown) => mockSetToken(id, t),
  encryptTokenColumns: () => ({ access_token: 'enc-a', refresh_token: 'enc-r' }),
}));
jest.mock('../../auth/oauthScopePersistence', () => ({ persistGrantedScopes: (i: unknown) => mockPersist(i) }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const q: any = {
        select: () => q, eq: () => q, is: () => q, maybeSingle: async () => ({ data: mockExisting, error: null }),
        insert: (row: unknown) => { mockInserts.push(row); return { select: () => ({ single: async () => ({ data: { id: 'acct-new' }, error: null }) }) }; },
        update: (row: unknown) => { mockUpdates.push(row); return { eq: async () => ({ error: null }) }; },
      };
      return q;
    },
  },
}));

import handler from '../../../pages/api/auth/youtube/callback';

const GRANTED = 'https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl';
const fetchMock = jest.fn(async (url: string) => {
  if (url.startsWith('https://oauth2.googleapis.com/token')) {
    return { ok: true, status: 200, json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, ...(mockTokenScope === undefined ? {} : { scope: mockTokenScope }) }), text: async () => '' };
  }
  if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
    return { ok: true, status: 200, json: async () => ({ items: [{ id: 'UCchannel1', snippet: { title: 'My Channel', customUrl: '@my' } }] }), text: async () => '' };
  }
  throw new Error(`unexpected fetch ${url}`);
});
beforeAll(() => { (global as any).fetch = fetchMock; });
let warn: jest.SpyInstance;
beforeEach(() => {
  mockPersist.mockReset(); mockPersist.mockImplementation(async () => ({ persisted: true, scope_version_hash: 'h' }));
  mockSetToken.mockClear(); mockInserts.length = 0; mockUpdates.length = 0; fetchMock.mockClear();
  mockExisting = null; mockTokenScope = GRANTED;
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

function call() {
  const res: any = { _status: 200, _redirect: '' };
  res.status = (s: number) => { res._status = s; return res; };
  res.json = () => res;
  res.redirect = (u: string) => { res._redirect = u; return res; };
  return { req: { method: 'GET', query: { code: 'c', state: 's' }, headers: { host: 'localhost:3000' }, url: '/api/auth/youtube/callback' } as any, res };
}

describe('G1: the YouTube callback records the GRANTED scopes', () => {
  it('a successful connect persists exactly the scopes Google granted, on the saved account, after the token', async () => {
    const { req, res } = call();
    await (handler as any)(req, res);
    // the scenario is real: the connect succeeded and the token was stored on the new account
    expect(res._redirect).toMatch(/success=true/);
    expect(mockSetToken).toHaveBeenCalledWith('acct-new', expect.objectContaining({ access_token: 'at' }));
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(mockPersist).toHaveBeenCalledWith({ socialAccountId: 'acct-new', platform: 'youtube', grantedScopes: GRANTED.split(' ') });
    expect(mockSetToken.mock.invocationCallOrder[0]).toBeLessThan(mockPersist.mock.invocationCallOrder[0]);
  });

  it('CONTROL: a provider error never reaches the token or the scope write', async () => {
    const { req, res } = call();
    req.query = { error: 'access_denied', state: 's' };
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/error=access_denied/);
    expect(mockSetToken).not.toHaveBeenCalled();
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it('C1: a token response with NO scope never overwrites a known grant with "nothing granted": no write, a warning', async () => {
    mockTokenScope = undefined;
    const { req, res } = call();
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/success=true/);
    expect(mockSetToken).toHaveBeenCalledTimes(1);
    expect(mockPersist).not.toHaveBeenCalled();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('[youtube/callback] token response carried no scope'))).toBe(true);
  });

  it('C1 CONTROL: a blank scope string is the same as no scope (no write)', async () => {
    mockTokenScope = '  ';
    const { req, res } = call();
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/success=true/);
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it('m2: a RECONNECT (existing account) records the granted scopes on THAT account, no new row', async () => {
    mockExisting = { id: 'acct-existing' };
    const { req, res } = call();
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/success=true/);
    expect(mockInserts).toHaveLength(0);
    expect(mockUpdates.length).toBeGreaterThan(0);
    expect(mockSetToken).toHaveBeenCalledWith('acct-existing', expect.objectContaining({ access_token: 'at' }));
    expect(mockPersist).toHaveBeenCalledWith({ socialAccountId: 'acct-existing', platform: 'youtube', grantedScopes: GRANTED.split(' ') });
    expect(mockSetToken.mock.invocationCallOrder[0]).toBeLessThan(mockPersist.mock.invocationCallOrder[0]);
  });

  it('m3: a scope write that is not persisted still gives a successful connect (warned)', async () => {
    mockPersist.mockImplementation(async () => ({ persisted: false, scope_version_hash: 'h' }));
    const { req, res } = call();
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/success=true/);
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('[youtube/callback] granted scopes not recorded'))).toBe(true);
  });

  it('m3: a scope write that REJECTS still gives a successful connect: the token is already saved', async () => {
    mockPersist.mockImplementation(async () => { throw new Error('boom'); });
    const { req, res } = call();
    await (handler as any)(req, res);
    expect(res._redirect).toMatch(/success=true/);
    expect(mockSetToken).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('[youtube/callback] granted scopes not recorded'))).toBe(true);
  });
});
