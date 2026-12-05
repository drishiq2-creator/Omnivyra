/**
 * WP F2 (SH-6): a refresh that produced nothing is NOT proof the provider rejected the credential.
 *
 * Before: refreshExpiringSocialAccountsForCompany (the cron path) parked (markSocialAccountNeedsReauth ->
 * is_active=false) on ANY null from refreshPlatformToken. That wrapper also returns null for a timeout, a 5xx /
 * network error and an empty body - and had already recorded those as transient. One bad provider response
 * disconnected a live account.
 *
 * After: the caller counts the error and does not park. recordRefreshOutcome stays THE place that parks: at once on a
 * structural OAuth `invalid_grant` (RFC 6749 s5.2 `error` code on a 400/401 - never message text), and after
 * RETRY_CEILING on repeated transient failure.
 *
 * Real here: tokenRefreshFlows (cron + refreshPlatformToken), tokenRefreshCore (refreshYouTubeToken +
 * recordRefreshOutcome), oauthRefreshTimeout. Faked: axios, the db (ownedDbTable), tokenStore.
 */
export {};

type Row = Record<string, any>;
const mockDb: { accounts: Row[]; roles: Row[]; updates: Array<{ id: unknown; patch: Row }> } = { accounts: [], roles: [], updates: [] };
const mockAxiosPost = jest.fn();
const mockMarkNeedsReauth = jest.fn();
const mockGetToken = jest.fn();
const mockSetToken = jest.fn();

jest.mock('@/config', () => ({ config: {} }));
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockAxiosPost(...a), get: jest.fn() }, post: (...a: any[]) => mockAxiosPost(...a), get: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({}) } }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: async () => ({ client_id: 'cid', client_secret: 'csec' }) }));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: async (_k: string, fn: any) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: () => 'k' }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: (...a: any[]) => mockGetToken(...a),
  setToken: (...a: any[]) => mockSetToken(...a),
  markSocialAccountNeedsReauth: (...a: any[]) => mockMarkNeedsReauth(...a),
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    if (table === 'user_company_roles') {
      const f: Row = {};
      const c: any = {
        select: () => c,
        eq: (k: string, v: unknown) => { f[k] = v; return c; },
        then: (res: any, rej: any) => Promise.resolve({
          data: mockDb.roles.filter((r) => Object.entries(f).every(([k, v]) => r[k] === v)), error: null,
        }).then(res, rej),
      };
      return c;
    }
    if (table !== 'social_accounts') throw new Error(`unexpected table ${table}`);
    const eqs: Row = {};
    let inFilter: { k: string; vs: unknown[] } | null = null;
    let orCompany: string | null = null;
    const rows = () => mockDb.accounts.filter((r) =>
      Object.entries(eqs).every(([k, v]) => r[k] === v)
      && (!inFilter || inFilter.vs.includes(r[inFilter.k]))
      && (orCompany === null || r.company_id === orCompany || r.company_id === null));
    const c: any = {
      select: () => c,
      eq: (k: string, v: unknown) => { eqs[k] = v; return c; },
      in: (k: string, vs: unknown[]) => { inFilter = { k, vs }; return c; },
      or: (expr: string) => {
        // honours exactly the shape the cron builds: company_id.eq.<id>,company_id.is.null
        const m = /^company_id\.eq\.([^,]+),company_id\.is\.null$/.exec(expr);
        if (!m) throw new Error(`unexpected or() ${expr}`);
        orCompany = m[1];
        return c;
      },
      lt: () => Promise.resolve({ data: rows(), error: null }),
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      update: (patch: Row) => ({
        eq: (_k: string, id: unknown) => { mockDb.updates.push({ id, patch }); return Promise.resolve({ error: null }); },
      }),
    };
    return c;
  },
  ownedDbRpc: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const { refreshExpiringSocialAccountsForCompany, refreshPlatformToken } = require('../../auth/tokenRefreshFlows');
const timeoutMod = require('../../auth/oauthRefreshTimeout');
const { buildReadinessSignals } = require('../../../lib/readiness/buildReadinessSignals');
/* eslint-enable @typescript-eslint/no-var-requires */

const CO_A = 'co-A';
const CO_B = 'co-B';
const ytRow = (over: Row = {}): Row => ({
  id: 'acct-A', platform: 'youtube', user_id: 'u-A', company_id: CO_A, is_active: true,
  token_expires_at: new Date(Date.now() - 60_000).toISOString(), refresh_retry_count: 0, ...over,
});
const axiosErr = (response: Row | undefined, code?: string) => Object.assign(new Error('request failed'), { response, code });

beforeEach(() => {
  mockDb.accounts = [ytRow()];
  mockDb.roles = [{ user_id: 'u-A', company_id: CO_A, status: 'active' }, { user_id: 'u-B', company_id: CO_B, status: 'active' }];
  mockDb.updates = [];
  mockAxiosPost.mockReset();
  mockMarkNeedsReauth.mockReset();
  mockGetToken.mockReset();
  mockSetToken.mockReset();
  mockSetToken.mockImplementation(async () => undefined);
  mockGetToken.mockImplementation(async (id: string) => ({ access_token: `at-${id}`, refresh_token: `rt-${id}` }));
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

const patchesFor = (id: string) => mockDb.updates.filter((u) => u.id === id).map((u) => u.patch);
const refreshedWith = () => mockAxiosPost.mock.calls.map((c) => String(c[1]));

describe('F2 cron: a transient refresh failure is recorded, never parked by the caller', () => {
  it('scenario exists: the A account is selected and the provider token endpoint is actually called', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 503, data: {} }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(mockAxiosPost.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
  });

  it('1. YouTube 503: not parked; recorder writes refresh_returned_no_token (retryable, count 1); errors === 1', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 503, data: {} }));
    const s = await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    const [p] = patchesFor('acct-A');
    expect(p).toMatchObject({ refresh_status: 'REFRESH_FAILED_RETRYABLE', last_refresh_error: 'refresh_returned_no_token', refresh_retry_count: 1 });
    expect(p).not.toHaveProperty('is_active');
  });

  it('2. timeout (ECONNABORTED): not parked; recorded as refresh_timeout', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr(undefined, 'ECONNABORTED'));
    const s = await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(patchesFor('acct-A')).toEqual([expect.objectContaining({ last_refresh_error: 'refresh_timeout' })]);
    expect(patchesFor('acct-A')[0]).not.toHaveProperty('is_active');
  });

  it('3. structural invalid_grant (400 + error code): recorder parks AT ONCE (PROVIDER_REAUTH_REQUIRED, is_active false)', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(patchesFor('acct-A')).toEqual([expect.objectContaining({
      refresh_status: 'PROVIDER_REAUTH_REQUIRED', last_refresh_error: 'invalid_grant', is_active: false,
    })]);
  });

  it('4. control for 3: invalid_grant only in error_description text is NOT structural -> transient, not parked', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error_description: 'invalid_grant' } }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    const [p] = patchesFor('acct-A');
    expect(p).toMatchObject({ refresh_status: 'REFRESH_FAILED_RETRYABLE', last_refresh_error: 'refresh_returned_no_token' });
    expect(p).not.toHaveProperty('is_active');
  });

  it('invalid_client (401 + code): operator-attention FATAL, not parked', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 401, data: { error: 'invalid_client' } }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    const [p] = patchesFor('acct-A');
    expect(p).toMatchObject({ refresh_status: 'REFRESH_FAILED_FATAL', last_refresh_error: 'invalid_client' });
    expect(p).not.toHaveProperty('is_active');
  });

  it('bounded retries still park: the 4th consecutive transient failure parks through the recorder', async () => {
    mockDb.accounts = [ytRow({ refresh_retry_count: 3 })];
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 503, data: {} }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(patchesFor('acct-A')).toEqual([expect.objectContaining({
      refresh_status: 'PROVIDER_REAUTH_REQUIRED', refresh_retry_count: 4, is_active: false,
    })]);
  });

  it('control: a successful refresh records success and nothing parks', async () => {
    mockAxiosPost.mockResolvedValue({ data: { access_token: 'at-new', expires_in: 3600 } });
    const s = await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(s.refreshed).toBe(1);
    expect(patchesFor('acct-A')).toEqual([expect.objectContaining({ refresh_status: 'CONNECTED' })]);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('5. tenant: a company-A run never refreshes or records company B\'s row (same user); A IS refreshed (paired control)', async () => {
    mockDb.accounts = [ytRow(), ytRow({ id: 'acct-B', company_id: CO_B })];
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    await refreshExpiringSocialAccountsForCompany(CO_A);
    expect(refreshedWith().some((b) => b.includes('rt-acct-A'))).toBe(true);
    expect(refreshedWith().some((b) => b.includes('rt-acct-B'))).toBe(false);
    expect(mockGetToken).not.toHaveBeenCalledWith('acct-B');
    expect(patchesFor('acct-B')).toEqual([]);
    expect(patchesFor('acct-A')[0]).toMatchObject({ is_active: false });
  });
});

describe('F2 oauthTokenErrorCode: structural only', () => {
  const cases: Array<[string, unknown, string | null]> = [
    ['200 ok', { response: { status: 200, data: { error: 'invalid_grant' } } }, null],
    ['500 with code', { response: { status: 500, data: { error: 'invalid_grant' } } }, null],
    ['400 without code', { response: { status: 400, data: {} } }, null],
    ['400 text only', { response: { status: 400, data: { error_description: 'invalid_grant' } } }, null],
    ['400 other code', { response: { status: 400, data: { error: 'invalid_request' } } }, null],
    ['400 invalid_grant', { response: { status: 400, data: { error: 'invalid_grant' } } }, 'invalid_grant'],
    ['401 invalid_client', { response: { status: 401, data: { error: 'invalid_client' } } }, 'invalid_client'],
    ['Graph error object', { response: { status: 400, data: { error: { message: 'invalid_grant' } } } }, null],
    ['no response', new Error('invalid_grant'), null],
    ['null', null, null],
  ];
  it.each(cases)('%s', (_n, err, expected) => {
    expect(timeoutMod.oauthTokenErrorCode(err)).toBe(expected);
  });
});

describe('F2 readiness: stored (upper-case) refresh_status reaches the permission signal', () => {
  const signals = (refresh_status: string | null) => buildReadinessSignals({
    profile: null, features: [], websiteSnapshot: null, blogsCount: null, templatesCount: null, mediaCount: null, automation: null,
    socialAccounts: [{ category: 'social', connected: true, expired: false, refresh_status }],
  }).channels;
  it('6. PROVIDER_REAUTH_REQUIRED -> permissionIssueCount 1, not publish-ready', () => {
    expect(signals('PROVIDER_REAUTH_REQUIRED')).toMatchObject({ permissionIssueCount: 1, publishReadyCount: 0 });
  });
  it('REFRESH_FAILED_FATAL -> permissionIssueCount 1', () => {
    expect(signals('REFRESH_FAILED_FATAL')).toMatchObject({ permissionIssueCount: 1 });
  });
  it('controls: CONNECTED and REFRESH_FAILED_RETRYABLE (still connected, retrying) are not permission issues', () => {
    expect(signals('CONNECTED')).toMatchObject({ permissionIssueCount: 0, publishReadyCount: 1 });
    expect(signals('REFRESH_FAILED_RETRYABLE')).toMatchObject({ permissionIssueCount: 0, publishReadyCount: 1 });
  });
});

describe('F2 rotating-refresh race: invalid_grant parks only if the REJECTED refresh token is still the stored one', () => {
  // Non-X refreshers take no refresh lock. Two overlapping refreshes of one rotating-token account (TikTok, Pinterest):
  // the winner rotates the refresh token, the loser presents the old one and gets invalid_grant. That is not a dead
  // credential, and parking it disconnected a healthy account.
  const store: Record<string, { access_token: string; refresh_token: string }> = {};
  const tok0 = { access_token: 'at-0', refresh_token: 'rt-0' };
  beforeEach(() => {
    mockDb.accounts = [ytRow({ id: 'acct-T', platform: 'tiktok' })];
    store['acct-T'] = { ...tok0 };
    mockGetToken.mockImplementation(async (id: string) => (store[id] ? { ...store[id] } : null));
    mockSetToken.mockImplementation(async (id: string, t: any) => { store[id] = { access_token: t.access_token, refresh_token: t.refresh_token }; });
  });
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const parked = () => patchesFor('acct-T').some((p) => p.is_active === false);

  it('R1 race: winner rotates rt-0 -> rt-1, loser gets invalid_grant for rt-0 -> NOT parked, nothing recorded as invalid_grant', async () => {
    let n = 0;
    mockAxiosPost.mockImplementation(async () => {
      n += 1;
      if (n === 1) { await delay(5); return { data: { data: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 7200 } } }; }
      await delay(30);
      throw axiosErr({ status: 400, data: { error: 'invalid_grant' } });
    });
    const [a, b] = await Promise.all([refreshPlatformToken('tiktok', 'acct-T', { ...tok0 }), refreshPlatformToken('tiktok', 'acct-T', { ...tok0 })]);
    expect(mockAxiosPost).toHaveBeenCalledTimes(2); // scenario exists: both refreshes reached the provider
    expect([a?.access_token, b?.access_token]).toContain('at-1');
    expect(store['acct-T'].refresh_token).toBe('rt-1');
    expect(parked()).toBe(false);
    expect(patchesFor('acct-T').some((p) => p.last_refresh_error === 'invalid_grant')).toBe(false);
    expect(patchesFor('acct-T').some((p) => p.refresh_status === 'CONNECTED')).toBe(true);
  });

  it('R2 control (no rotation): invalid_grant for the token that is STILL stored parks at once', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    await refreshPlatformToken('tiktok', 'acct-T', { ...tok0 });
    expect(parked()).toBe(true);
    expect(patchesFor('acct-T')).toEqual([expect.objectContaining({ refresh_status: 'PROVIDER_REAUTH_REQUIRED', last_refresh_error: 'invalid_grant' })]);
  });

  it('R3: the stored token cannot be re-read -> UNKNOWN, so not parked; recorded as a transient failure', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    mockGetToken.mockImplementation(async () => { throw new Error('db down'); });
    await refreshPlatformToken('tiktok', 'acct-T', { ...tok0 });
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(parked()).toBe(false);
    expect(patchesFor('acct-T')).toEqual([expect.objectContaining({ refresh_status: 'REFRESH_FAILED_RETRYABLE', last_refresh_error: 'refresh_returned_no_token' })]);
  });

  it('R3b: getToken answers null (its read/decrypt-failure value) -> UNKNOWN, not parked', async () => {
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    mockGetToken.mockImplementation(async () => null);
    await refreshPlatformToken('tiktok', 'acct-T', { ...tok0 });
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(parked()).toBe(false);
  });

  it("R4 tenant: a rotation on company B's account never excuses company A's rejected token", async () => {
    mockDb.accounts = [ytRow({ id: 'acct-T', platform: 'tiktok' }), ytRow({ id: 'acct-TB', platform: 'tiktok', company_id: CO_B })];
    store['acct-TB'] = { access_token: 'at-B9', refresh_token: 'rt-B9' }; // B rotated; A did not
    mockAxiosPost.mockRejectedValue(axiosErr({ status: 400, data: { error: 'invalid_grant' } }));
    await refreshPlatformToken('tiktok', 'acct-T', { ...tok0 });
    expect(parked()).toBe(true);
    expect(mockGetToken.mock.calls.every((c) => c[0] === 'acct-T')).toBe(true);
    expect(patchesFor('acct-TB')).toEqual([]);
  });
});
