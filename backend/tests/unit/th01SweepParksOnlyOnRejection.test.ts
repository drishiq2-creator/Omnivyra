/**
 * TH-01 B1 (Agent G on 06bacea2a; PL-273 fixed here, CT 2026-12-12): the sweep parked (markSocialAccountNeedsReauth ->
 * is_active=false) on ANY null from refreshPlatformToken. A single provider timeout or 5xx minutes before expiry
 * therefore disconnected a healthy account, and the next tick never selected it again (the sweep reads is_active
 * rows). For Threads that is fatal: an expired Threads token can never be refreshed.
 *
 * Now the sweep parks only when the shared recorder's state machine has classified the outcome as terminal
 * (refresh_status = PROVIDER_REAUTH_REQUIRED: invalid_grant / requires_reconnect / retries exhausted). A timeout, a
 * 5xx below the ceiling, or a status that cannot be read is counted (errors++) and retried next tick.
 *
 * Real sweep + real dispatcher + real refreshers + REAL recordRefreshOutcome; HTTP, token storage and the DB are
 * faked. The DB fake is one in-memory social_accounts table, so what the recorder WRITES is what the sweep READS.
 * X is not touched by this change; its branch stays pinned by refreshCronQuarantine / refreshCronReadFailure.
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockSetToken = jest.fn();
const mockGet = jest.fn();
const mockPost = jest.fn();
type Row = Record<string, any> & { id: string; platform: string; token_expires_at: string; is_active: boolean };
let table: Record<string, Row> = {};
let statusReadFails = false;

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('axios', () => {
  const a = { get: (...x: unknown[]) => mockGet(...x), post: (...x: unknown[]) => mockPost(...x), isAxiosError: () => true };
  return { __esModule: true, default: a, ...a };
});
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({}) } }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: async () => ({ client_id: 'id', client_secret: 'sec' }) }));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: async (_k: string, fn: any) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: () => 'k' }));
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  getToken: async (id: string) => {
    const r = table[id];
    return r ? { access_token: `ACCESS_${id}`, refresh_token: r.refresh_token ?? undefined, expires_at: r.token_expires_at, token_type: 'Bearer' } : null;
  },
  setToken: (...a: any[]) => mockSetToken(...a),
  markSocialAccountNeedsReauth: (...a: any[]) => mockMarkNeedsReauth(...a),
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (name: string) => {
    if (name === 'user_company_roles') {
      return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [{ user_id: 'u-1' }] }) }) }) };
    }
    const q: { select: string; eq: Record<string, unknown> } = { select: '', eq: {} };
    const chain: any = {
      select: (s: string) => { q.select = s; return chain; },
      in: () => chain, or: () => chain,
      eq: (c: string, v: unknown) => { q.eq[c] = v; return chain; },
      lt: (_c: string, v: string) => Promise.resolve({
        data: Object.values(table).filter((r) => r.is_active && Date.parse(r.token_expires_at) < Date.parse(v)).map((r) => ({ ...r })),
        error: null,
      }),
      maybeSingle: async () => {
        if (statusReadFails && q.select.includes('refresh_status')) return { data: null, error: { message: 'status read failed' } };
        const r = table[String(q.eq.id)];
        return { data: r ? { ...r } : null, error: null };
      },
      update: (patch: Record<string, unknown>) => ({
        eq: async (_c: string, id: string) => { if (table[id]) Object.assign(table[id], patch); return { error: null }; },
      }),
    };
    return chain;
  },
}));

import { refreshExpiringSocialAccountsForCompany } from '../../auth/tokenRefreshFlows';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const timeoutError = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
const httpError = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
const row = (id: string, platform: string, extra: Record<string, unknown> = {}): Row =>
  ({ id, platform, token_expires_at: inMs(10 * MIN), is_active: true, refresh_status: 'CONNECTED', refresh_retry_count: 0, ...extra });
const put = (...rows: Row[]) => { for (const r of rows) table[r.id] = r; };

beforeEach(() => {
  jest.clearAllMocks();
  table = {};
  statusReadFails = false;
  mockSetToken.mockResolvedValue(undefined);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('B1: a refresh that proves nothing about the credential never parks the account', () => {
  it('a YouTube TIMEOUT 10 minutes before expiry: counted, NOT parked, still selectable next tick', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1' }));
    mockPost.mockRejectedValue(timeoutError());

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    // scenario exists: the provider was asked, and the recorder classified it as a retryable timeout
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(table.yt.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(table.yt.last_refresh_error).toBe('refresh_timeout');
    expect(s).toMatchObject({ refreshed: 0, errors: 1 });
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('a YouTube 5xx below the retry ceiling: counted (retry 1), NOT parked', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1' }));
    mockPost.mockRejectedValue(httpError(503, { error: 'backend_error' }));

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(table.yt.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(table.yt.refresh_retry_count).toBe(1);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('a Threads TIMEOUT 10 minutes before expiry: counted, NOT parked (an expired Threads token is unrecoverable)', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(timeoutError());

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(table.th.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('the refresh status cannot be read after a null: counted, NOT parked (unknown is not a rejection)', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1' }));
    mockPost.mockRejectedValue(httpError(503, {}));
    statusReadFails = true;

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });
});

describe('B1: a definite rejection still parks', () => {
  it('invalid_grant from the provider: recorder says PROVIDER_REAUTH_REQUIRED, the sweep parks it once', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(httpError(400, { error: 'invalid_grant', error_description: 'token revoked' }));

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(table.th.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).toHaveBeenCalledTimes(1);
    expect(mockMarkNeedsReauth).toHaveBeenCalledWith('th', expect.stringContaining('threads'));
  });

  it('retries exhausted (a 5xx at retry 3 -> 4 = ceiling): recorder says PROVIDER_REAUTH_REQUIRED, the sweep parks it', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1', refresh_retry_count: 3, refresh_status: 'REFRESH_FAILED_RETRYABLE' }));
    mockPost.mockRejectedValue(httpError(503, {}));

    await refreshExpiringSocialAccountsForCompany('co-1');

    expect(table.yt.refresh_retry_count).toBe(4);
    expect(table.yt.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(mockMarkNeedsReauth).toHaveBeenCalledWith('yt', expect.stringContaining('youtube'));
  });

  it('an early (5 days left) Threads renewal that is definitively rejected also parks', async () => {
    put(row('th', 'threads', { token_expires_at: inMs(5 * DAY), last_successful_refresh_at: new Date(Date.now() - 30 * DAY).toISOString() }));
    mockGet.mockRejectedValue(httpError(400, { error: 'invalid_grant' }));

    await refreshExpiringSocialAccountsForCompany('co-1');

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockMarkNeedsReauth).toHaveBeenCalledWith('th', expect.any(String));
  });

  it('m2: the park reason names the platform and does not claim a stored refresh credential', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(httpError(400, { error: 'invalid_grant' }));
    await refreshExpiringSocialAccountsForCompany('co-1');
    const reason = String(mockMarkNeedsReauth.mock.calls[0][1]);
    expect(reason).toContain('threads');
    expect(reason).not.toMatch(/refresh credential/);
    for (const s of ['ACCESS_', 'Bearer', 'access_token']) expect(reason).not.toContain(s);
  });
});

describe('m3: the sweep matches the Threads platform case-insensitively, as the dispatcher does', () => {
  it("a 'Threads' row (no refresh token) is refreshed, not skipped", async () => {
    put(row('th', 'Threads'));
    mockGet.mockResolvedValue({ data: { access_token: 'NEW', expires_in: 5183944 } });

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ refreshed: 1, skipped: 0 });
  });

  it("a 'Threads' row with 5 days left is renewed early", async () => {
    put(row('th', 'Threads', { token_expires_at: inMs(5 * DAY) }));
    mockGet.mockResolvedValue({ data: { access_token: 'NEW', expires_in: 5183944 } });

    expect(await refreshExpiringSocialAccountsForCompany('co-1')).toMatchObject({ refreshed: 1 });
  });
});
