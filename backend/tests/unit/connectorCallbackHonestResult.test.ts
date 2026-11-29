/**
 * EXT01 E1-a (callers) — the community-AI Meta / LinkedIn / Reddit callbacks do
 * not redirect `status=success` when the social_accounts write failed.
 *
 * Before: each callback awaited `dualWriteSocialAccount` (which returned void and
 * swallowed every write error) and then unconditionally redirected
 * `?connected=<p>&status=success`.
 *
 * Driven through the REAL callbacks with the route-auth harness (same mocks as
 * sec91BConnectorState). Each refusal is paired with a success control.
 */
import { seed, invoke, USER_A } from '../helpers/routeAuthHarness';

jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'production', OAUTH_STATE_HMAC_KEY: 'e1-honest-result-hmac-key' } }));
jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
jest.mock('../../services/supabaseAuthService', () => require('../helpers/routeAuthHarness').authModule());
jest.mock('../../security/IdentityResolver', () => require('../helpers/routeAuthHarness').identityModule());
jest.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}));
jest.mock('../../../lib/supabase/publishableKey', () => ({ requireSupabasePublishableKey: () => 'fake-publishable' }));
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async () => ({ client_id: 'test-client-id', client_secret: 'test-client-secret', source: 'test' })),
}));
const mockLogOAuthEvent = jest.fn();
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: (...a: unknown[]) => mockLogOAuthEvent(...a), safeHost: () => 'localhost' }));
const mockSaveToken = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../services/platformTokenService', () => ({ saveToken: (...a: unknown[]) => mockSaveToken(...a) }));
const mockDualWrite = jest.fn();
jest.mock('../../auth/tokenStore', () => ({ dualWriteSocialAccount: (...a: unknown[]) => mockDualWrite(...a) }));
jest.mock('../../auth/oauthScopePersistence', () => ({
  normaliseScopes: () => [], persistGrantedScopesByPlatformUser: jest.fn(async () => undefined),
}));
const mockSyncIg = jest.fn(async (..._a: unknown[]) => ({ instagramAccounts: [], threadsAccounts: [] }));
jest.mock('../../services/metaDerivedAccountsService', () => ({
  syncInstagramAndThreadsFromMeta: (...a: unknown[]) => mockSyncIg(...a),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { encodeOAuthState } = require('../../auth/oauthState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const route = (p: string) => require(`../../../pages/api/community-ai/connectors/${p}`).default;

const ORG_A = '11111111-1111-4111-8111-11111111111a';

const fetchMock = jest.fn(async (..._a: unknown[]) => ({
  ok: true, status: 200, statusText: 'OK',
  json: async () => ({ access_token: 'provider-at-secret', expires_in: 3600, id: 'plat-user', name: 'Acct', sub: 'plat-user', scope: '' }),
  text: async () => '{}',
}));
beforeAll(() => { (global as any).fetch = fetchMock; });
beforeEach(() => {
  seed({
    companies: [{ id: ORG_A, status: 'active', name: 'Org A' }],
    user_company_roles: [{ user_id: USER_A, company_id: ORG_A, role: 'COMPANY_ADMIN', status: 'active' }],
  });
  fetchMock.mockClear();
  mockDualWrite.mockReset();
  mockSaveToken.mockClear();
  mockSyncIg.mockClear();
  mockLogOAuthEvent.mockClear();
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('../helpers/routeAuthHarness').assertNoHarnessConfigurationError();
});

const callback = (p: string) => {
  const st = encodeOAuthState({ companyId: ORG_A, tenantId: ORG_A, userId: USER_A, flow: 'community-ai', returnTo: '/community-ai/connectors' });
  return invoke(route(`${p}/callback`), { method: 'GET', as: 'A', query: { code: 'auth-code', state: st } });
};

const FAILURES = [
  { ok: false, reason: 'insert_constraint', constraint: 'social_accounts_facebook_token_chk', message: 'check violation' },
  { ok: false, reason: 'insert_failed', message: 'TypeError: fetch failed' },
  { ok: false, reason: 'update_failed', message: 'permission denied' },
  { ok: false, reason: 'lookup_failed', message: 'timeout' },
];

describe.each(['meta', 'linkedin', 'reddit'])('/api/community-ai/connectors/%s/callback', (p) => {
  it('CONTROL: an ok:true write redirects with status=success', async () => {
    mockDualWrite.mockResolvedValue({ ok: true, socialAccountId: 'acct-1', op: 'insert' });
    const r = await callback(p);
    expect(mockDualWrite).toHaveBeenCalledTimes(1);
    expect(String(r.redirect)).toMatch(/status=success/);
    expect(mockLogOAuthEvent.mock.calls.some((c) => (c[0] as any).event === 'oauth_success')).toBe(true);
  });

  it.each(FAILURES.map((f) => [f.reason, f]))('CRITICAL: a %s write redirects to an error, never success', async (_r, failure) => {
    mockDualWrite.mockResolvedValue(failure);
    const r = await callback(p);
    expect(mockDualWrite).toHaveBeenCalledTimes(1); // the scenario EXISTS: the write ran and failed
    expect(String(r.redirect)).toMatch(/error=/);
    expect(String(r.redirect)).not.toMatch(/status=success/);
    expect(mockLogOAuthEvent.mock.calls.some((c) => (c[0] as any).event === 'oauth_success')).toBe(false);
    const failureEvent = mockLogOAuthEvent.mock.calls.map((c) => c[0] as any).find((e) => e.event === 'oauth_failure');
    expect(failureEvent).toMatchObject({ failure_point: 'persistence_failed' });
    expect(String(failureEvent.failure_detail)).toContain((failure as any).reason);
    expect(JSON.stringify(mockLogOAuthEvent.mock.calls) + String(r.redirect)).not.toContain('provider-at-secret');
  });

  it('CRITICAL: an undefined result (the old void contract) is not success', async () => {
    mockDualWrite.mockResolvedValue(undefined);
    const r = await callback(p);
    expect(String(r.redirect)).toMatch(/error=/);
    expect(String(r.redirect)).not.toMatch(/status=success/);
  });
});

// EXT01 E1 follow-up: community_ai_platform_tokens.connected_by_user_id is disconnect
// authority and selects whose social_accounts a disconnect wipes. saveToken is an upsert
// with no pre-image, so it is written only AFTER a confirmed social_accounts write.
describe.each(['meta', 'linkedin', 'reddit'])('%s: no leftover connector authority after a failed write', (p) => {
  it('CRITICAL: a failed social_accounts write never calls saveToken (connected_by_user_id untouched)', async () => {
    mockDualWrite.mockResolvedValue({ ok: false, reason: 'insert_failed', message: 'x' });
    const r = await callback(p);
    expect(mockDualWrite).toHaveBeenCalledTimes(1); // the failing write ran
    expect(String(r.redirect)).toMatch(/error=/);
    expect(mockSaveToken).not.toHaveBeenCalled();
  });

  it('CONTROL: a confirmed write records the connector metadata for the session user, after the write', async () => {
    mockDualWrite.mockResolvedValue({ ok: true, socialAccountId: 'acct-1', op: 'update' });
    const r = await callback(p);
    expect(String(r.redirect)).toMatch(/status=success/);
    expect(mockSaveToken).toHaveBeenCalled();
    for (const call of mockSaveToken.mock.calls) {
      expect((call[3] as { connected_by_user_id?: string }).connected_by_user_id).toBe(USER_A);
    }
    // ordering: the first saveToken happened after the dual-write
    expect(mockSaveToken.mock.invocationCallOrder[0]).toBeGreaterThan(mockDualWrite.mock.invocationCallOrder[0]);
  });
});

describe('meta-specific', () => {
  it('a failed Facebook write does not derive Instagram/Threads rows', async () => {
    mockDualWrite.mockResolvedValue(FAILURES[0]);
    await callback('meta');
    expect(mockSyncIg).not.toHaveBeenCalled();
  });

  it('CONTROL: a successful Facebook write does derive Instagram/Threads rows', async () => {
    mockDualWrite.mockResolvedValue({ ok: true, socialAccountId: 'acct-1', op: 'insert' });
    await callback('meta');
    expect(mockSyncIg).toHaveBeenCalledTimes(1);
  });

  it('the Facebook CHECK failure says the Page token was not obtained and nothing was connected', async () => {
    mockDualWrite.mockResolvedValue(FAILURES[0]);
    const r = await callback('meta');
    const msg = decodeURIComponent(new URL(String(r.redirect), 'http://x').searchParams.get('error') ?? '');
    expect(msg).toMatch(/Page/);
    expect(msg).toMatch(/not connected/i);
  });
});
