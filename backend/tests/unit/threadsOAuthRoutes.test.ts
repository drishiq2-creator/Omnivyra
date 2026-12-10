/**
 * TH-01 Threads OAuth start + callback routes (ROUTE-AUTH-001 guard chain, real).
 * MOCKED: database, identity provider (routeAuthHarness), the Threads app config
 * row and every Threads HTTP call (fixtures from developers.facebook.com/
 * documentation/threads, read 2026-12-09). No live call.
 */
import { seed, invoke, writeCalls, rows, failTable, consumeRefusals, USER_A, USER_B } from '../helpers/routeAuthHarness';

jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'th01-test-hmac-key' } }));
jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
jest.mock('../../services/supabaseAuthService', () => require('../helpers/routeAuthHarness').authModule());
jest.mock('../../security/IdentityResolver', () => require('../helpers/routeAuthHarness').identityModule());
jest.mock('../../auth/getCanonicalOAuthRedirectUri', () => ({
  getCanonicalOAuthRedirectUri: (p: string) => `https://www.omnivyra.com/api/auth/${p}/callback`,
}));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'www.omnivyra.com' }));
const mockSetToken = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../auth/tokenStore', () => ({
  setToken: (...a: unknown[]) => mockSetToken(...a),
  encryptTokenColumns: () => ({ access_token: 'enc-access', refresh_token: null }),
}));
const mockPersistScopes = jest.fn(async (..._a: unknown[]) => ({ persisted: true, scope_version_hash: 'h' }));
jest.mock('../../auth/oauthScopePersistence', () => ({
  ...jest.requireActual('../../auth/oauthScopePersistence'),
  persistGrantedScopes: (...a: unknown[]) => mockPersistScopes(...a),
}));
const mockConfig = jest.fn();
jest.mock('../../services/platformOauthConfigService', () => ({ getPlatformOAuthConfig: (...a: unknown[]) => mockConfig(...a) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encodeOAuthState, decodeOAuthState } = require('../../auth/oauthState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const start = require('../../../pages/api/auth/threads').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const callback = require('../../../pages/api/auth/threads/callback').default;

const UCO_A = '11111111-1111-4111-8111-11111111111a';
const UCO_B = '22222222-2222-4222-8222-22222222222b';
const TH_USER = '9007199254740993';
let grantedScopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies'];

const fetchMock = jest.fn(async (input: unknown) => {
  const url = String(input);
  let raw: string;
  if (url.endsWith('/oauth/access_token')) raw = `{"access_token":"THshort","token_type":"bearer","user_id":${TH_USER}}`;
  else if (url.includes('/access_token?grant_type=th_exchange_token')) raw = '{"access_token":"THlong","token_type":"bearer","expires_in":5183944}';
  else if (url.includes('/debug_token?')) raw = `{"data":{"is_valid":true,"scopes":${JSON.stringify(grantedScopes)},"user_id":${TH_USER}}}`;
  else if (url.includes('/v1.0/me?')) raw = `{"id":"${TH_USER}","username":"brand.co","name":"Brand Co"}`;
  else throw new Error(`unexpected fetch ${url}`);
  return { ok: true, status: 200, text: async () => raw } as unknown as Response;
});

beforeAll(() => { (global as any).fetch = fetchMock; });
beforeEach(() => {
  seed({
    companies: [
      { id: UCO_A, status: 'active', name: 'UUID Company A' },
      { id: UCO_B, status: 'active', name: 'UUID Company B' },
    ],
    user_company_roles: [
      { user_id: USER_A, company_id: UCO_A, role: 'COMPANY_ADMIN', status: 'active' },
      { user_id: USER_B, company_id: UCO_B, role: 'COMPANY_ADMIN', status: 'active' },
    ],
  });
  grantedScopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies'];
  fetchMock.mockClear();
  mockSetToken.mockClear();
  mockPersistScopes.mockClear();
  mockConfig.mockReset();
  mockConfig.mockResolvedValue({ platform: 'threads', client_id: 'th-app-id', client_secret: 'th-secret', enabled: true });
});

describe('GET /api/auth/threads (start)', () => {
  it('no session -> 401, no redirect', async () => {
    const r = await invoke(start, { method: 'GET', as: null, query: { companyId: UCO_A } });
    expect(r.status).toBe(401);
    expect(r.redirect).toBeNull();
  });

  it('session A naming company B -> 403, no redirect', async () => {
    const r = await invoke(start, { method: 'GET', as: 'A', query: { companyId: UCO_B } });
    expect(r.status).toBe(403);
    expect(r.redirect).toBeNull();
  });

  it('own company -> threads.com authorize with threads_* scopes and a state naming the SESSION user', async () => {
    const r = await invoke(start, { method: 'GET', as: 'A', query: { companyId: UCO_A, userId: USER_B } });
    const u = new URL(String(r.redirect));
    expect(u.origin + u.pathname).toBe('https://threads.com/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('th-app-id');
    expect(u.searchParams.get('redirect_uri')).toBe('https://www.omnivyra.com/api/auth/threads/callback');
    expect(u.searchParams.get('scope')).toBe('threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies');
    const st = decodeOAuthState(u.searchParams.get('state') ?? undefined);
    expect(st).toMatchObject({ valid: true, userId: USER_A, companyId: UCO_A });
    expect(st.provider).toBe('threads'); // NB-4: signed provider discriminator
  });

  it('the Facebook app config (current alias) is refused, never sent to Threads', async () => {
    mockConfig.mockResolvedValue({ platform: 'facebook', client_id: 'fb-app', client_secret: 's', enabled: true });
    const r = await invoke(start, { method: 'GET', as: 'A', query: { companyId: UCO_A } });
    expect(String(r.redirect)).toMatch(/^\/social-platforms\?error=.*THREADS_APP_SHARES_FACEBOOK_CONFIG/);
    expect(String(r.redirect)).not.toContain('fb-app');
  });
});

const socialWrites = () => writeCalls(['social_accounts']);
const cb = (as: 'A' | 'B' | null, st: Record<string, unknown>, extra: Record<string, string> = {}) =>
  invoke(callback, { method: 'GET', as, query: { code: 'AQB-code#_', state: encodeOAuthState({ provider: 'threads', ...st }), ...extra } });

describe('GET /api/auth/threads/callback', () => {
  it('state for company B finished by session A -> denied, no Threads call, nothing written', async () => {
    const r = await cb('A', { companyId: UCO_B, userId: USER_A, returnTo: '/social-platforms' });
    expect(r.redirect).toMatch(/error=/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socialWrites()).toHaveLength(0);
  });

  it('state user B finished by session A -> denied, no Threads call', async () => {
    const r = await cb('A', { companyId: UCO_A, userId: USER_B, returnTo: '/social-platforms' });
    expect(r.redirect).toMatch(/error=/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socialWrites()).toHaveLength(0);
  });

  it('no session -> denied, no Threads call', async () => {
    const r = await cb(null, { companyId: UCO_A, userId: USER_A });
    expect(r.redirect).toMatch(/error=/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('user cancelled (error=access_denied) -> error redirect, no call', async () => {
    const r = await cb('A', { companyId: UCO_A, userId: USER_A }, { error: 'access_denied' });
    expect(decodeURIComponent(String(r.redirect))).toMatch(/cancelled/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('threads_basic not granted -> refused, NOTHING saved', async () => {
    grantedScopes = ['threads_content_publish'];
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    expect(decodeURIComponent(String(r.redirect))).toMatch(/error=Threads permission not granted: threads_basic/);
    expect(socialWrites()).toHaveLength(0);
    expect(mockSetToken).not.toHaveBeenCalled();
  });

  it('happy path: a threads row for the session user + company, Threads user id as text, real granted scopes', async () => {
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    expect(r.redirect).toMatch(/connected=threads/);
    expect(r.redirect).toMatch(/success=true/);
    const insert = socialWrites().find((c: any) => c.op === 'insert') as any;
    expect(insert).toBeTruthy();
    const payload = Array.isArray(insert.payload) ? insert.payload[0] : insert.payload;
    expect(payload).toMatchObject({ platform: 'threads', platform_user_id: TH_USER, user_id: USER_A, company_id: UCO_A, is_active: true });
    expect(mockSetToken).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ access_token: 'THlong' }));
    expect(mockPersistScopes).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'threads',
      grantedScopes: ['threads_basic', 'threads_content_publish', 'threads_manage_replies', 'threads_read_replies'],
    }));
    const exchange = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/oauth/access_token')) as any;
    expect(String(exchange[1].body)).toContain('code=AQB-code&'); // "#_" stripped
    expect(String(r.redirect)).not.toMatch(/THlong|THshort|th-secret/);
  });
});

describe('CT G review 2026-12-10: state, company id, scope persistence (NB-3, NB-4, NB-5)', () => {
  it('NB-4: a valid state WITHOUT a user is refused before any Threads call', async () => {
    const r = await cb('A', { companyId: UCO_A, returnTo: '/social-platforms' });
    expect(r.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socialWrites()).toHaveLength(0);
  });

  it('NB-4: a state minted for another provider (or none) is refused', async () => {
    for (const provider of ['facebook', '']) {
      const r = await invoke(callback, { method: 'GET', as: 'A', query: { code: 'c', state: encodeOAuthState({ provider, companyId: UCO_A, userId: USER_A }) } });
      expect(r.status).toBe(401);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('NB-5: a non-UUID company id is refused (start 400; callback 401), never saved as "no company"', async () => {
    const s = await invoke(start, { method: 'GET', as: 'A', query: { companyId: 'acme-inc' } });
    expect(s.status).toBe(400);
    expect(s.redirect ?? null).toBeNull();
    const r = await cb('A', { companyId: 'acme-inc', userId: USER_A });
    expect(r.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socialWrites()).toHaveLength(0);
  });

  it('NB-3: granted scopes not saved -> the connect FAILS (no success redirect)', async () => {
    mockPersistScopes.mockResolvedValueOnce({ persisted: false, scope_version_hash: 'h' });
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    expect(String(r.redirect)).not.toMatch(/success=true|connected=threads/);
    expect(decodeURIComponent(String(r.redirect))).toMatch(/error=Could not save the Threads permissions/);
    // CT G N-4: the token-bearing row is parked as needs-reconnect, never left looking connected.
    const row = (rows('social_accounts') as any[]).find((a) => a.platform === 'threads' && a.platform_user_id === TH_USER);
    expect(row).toMatchObject({ is_active: false, connection_state: 'PROVIDER_REAUTH_REQUIRED', last_provider_error: 'threads_scopes_not_saved' });
    expect(decodeURIComponent(String(r.redirect))).toMatch(/marked for reconnection/);
  });

  it('N-4: a later successful connect re-activates the same row (upsert, not a duplicate)', async () => {
    mockPersistScopes.mockResolvedValueOnce({ persisted: false, scope_version_hash: 'h' });
    await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    expect(r.redirect).toMatch(/connected=threads/);
    const mine = (rows('social_accounts') as any[]).filter((a) => a.platform === 'threads' && a.platform_user_id === TH_USER);
    expect(mine).toHaveLength(1);
    expect(mine[0].is_active).toBe(true);
  });

  it('N-4: if parking the row also fails, the message says so honestly', async () => {
    mockPersistScopes.mockImplementationOnce(async () => {
      failTable('social_accounts', 'update');
      return { persisted: false, scope_version_hash: 'h' };
    });
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    expect(decodeURIComponent(String(r.redirect))).toMatch(/could not be marked for reconnection/);
    expect(String(r.redirect)).not.toMatch(/success=true/);
    consumeRefusals();
  });

  it('N4-a: the park update matches 0 rows (error null) -> the honest "could not be marked" message', async () => {
    mockPersistScopes.mockImplementationOnce(async () => {
      // The row vanishes before the park: the update returns error:null with 0 rows.
      const t = rows('social_accounts') as any[];
      const i = t.findIndex((a) => a.platform === 'threads' && a.platform_user_id === TH_USER);
      expect(i).toBeGreaterThanOrEqual(0); // the scenario exists (the row was saved first)
      t.splice(i, 1);
      return { persisted: false, scope_version_hash: 'h' };
    });
    const r = await cb('A', { companyId: UCO_A, userId: USER_A, returnTo: '/social-platforms' });
    const msg = decodeURIComponent(String(r.redirect));
    expect(msg).toMatch(/could not be marked for reconnection/);
    expect(msg).not.toMatch(/the account is marked for reconnection/);
    expect(String(r.redirect)).not.toMatch(/success=true|connected=threads/);
  });
});
