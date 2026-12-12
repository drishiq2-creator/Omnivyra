/**
 * TH-01 defect 1 (CT 2026-12-12): a Threads token is renewed with th_refresh_token on graph.threads.net, never with
 * Facebook's fb_exchange_token and the Facebook app's credentials (which can never renew a Threads token, so the
 * connection died at 60 days). Threads has no refresh token, so the shared dispatcher must not skip it.
 *
 * Drives the REAL public refreshPlatformToken (dispatcher + recorder) and the REAL refreshThreadsToken; only HTTP
 * (axios), token storage and the DB write seam are faked. No real token is used.
 */
export {};

const dbWrites: Array<{ id: string; payload: Record<string, unknown> }> = [];
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn(() => ({
    update: (payload: Record<string, unknown>) => ({
      eq: async (_c: string, id: string) => { dbWrites.push({ id, payload }); return { error: null }; },
    }),
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { refresh_retry_count: 0 } }) }) }),
  })),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => {
  const a = { get: (...x: unknown[]) => mockGet(...x), post: (...x: unknown[]) => mockPost(...x), isAxiosError: () => false };
  return { __esModule: true, default: a, ...a };
});

const mockSetToken = jest.fn();
jest.mock('../../auth/tokenStore', () => {
  const actual = jest.requireActual('../../auth/tokenStore');
  return { ...actual, setToken: (...a: unknown[]) => mockSetToken(...a) };
});

const mockCreds = jest.fn();
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: (...a: unknown[]) => mockCreds(...a),
}));

import { refreshPlatformToken } from '../../auth/tokenRefreshFlows';
import { THREADS_REFRESH_URL, RefreshStateUnknownError } from '../../auth/tokenRefreshCore';
import { REFRESH_TIMEOUT_ERROR } from '../../auth/oauthRefreshTimeout';

const THREADS_TOKEN = { access_token: 'THREADS_ACCESS_SECRET', expires_at: '2099-01-01T00:00:00.000Z', token_type: 'Bearer' };
const lifecycle = () => dbWrites.filter((w) => 'last_refresh_attempt_at' in w.payload);
const last = (): Record<string, unknown> => lifecycle()[lifecycle().length - 1]?.payload ?? {};
const allCalls = () => JSON.stringify([...mockGet.mock.calls, ...mockPost.mock.calls]);

let logSpies: jest.SpyInstance[] = [];
afterEach(() => logSpies.forEach((x) => x.mockRestore()));
beforeEach(() => {
  jest.clearAllMocks();
  logSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
  dbWrites.length = 0;
  mockSetToken.mockResolvedValue(undefined);
  mockCreds.mockResolvedValue({ client_id: 'FB_APP_ID', client_secret: 'FB_APP_SECRET' });
});

describe('TH-01 defect 1: Threads token renewal', () => {
  it('refreshes with th_refresh_token on graph.threads.net in the DOCUMENTED form (access_token parameter), never Facebook', async () => {
    mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', token_type: 'bearer', expires_in: 5183944 } });

    const out = await refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never);

    expect(out?.access_token).toBe('NEW_THREADS_TOKEN');
    expect(mockGet).toHaveBeenCalledTimes(1);
    const [url, cfg] = mockGet.mock.calls[0] as [string, { params?: Record<string, unknown>; headers?: Record<string, string> }];
    expect(url).toBe('https://graph.threads.net/refresh_access_token');
    expect(url).toBe(THREADS_REFRESH_URL);
    // developers.facebook.com/docs/threads/get-started/long-lived-tokens: grant_type + access_token, no header form documented
    expect(cfg.params).toEqual({ grant_type: 'th_refresh_token', access_token: 'THREADS_ACCESS_SECRET' });
    // the token is a param (axios encodes it), never spliced into the URL string; never the Facebook exchange or an app credential
    expect(url).not.toContain('THREADS_ACCESS_SECRET');
    expect(allCalls()).not.toMatch(/graph\.facebook\.com|fb_exchange_token|FB_APP_SECRET|FB_APP_ID/);
    expect(mockCreds).not.toHaveBeenCalled();
    // stored, with the provider's expiry, and recorded as a success
    expect(mockSetToken).toHaveBeenCalledWith('acct-th', expect.objectContaining({ access_token: 'NEW_THREADS_TOKEN', token_type: 'Bearer' }));
    const exp = Date.parse(String((mockSetToken.mock.calls[0][1] as { expires_at: string }).expires_at));
    expect(Math.abs(exp - (Date.now() + 5183944 * 1000))).toBeLessThan(60_000);
    expect(last().last_successful_refresh_at).toBeTruthy();
  });

  it('a Threads account with NO refresh token is still refreshed (not skipped); control: facebook without one is skipped', async () => {
    mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', expires_in: 5183944 } });
    expect(await refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never)).not.toBeNull();
    expect(mockGet).toHaveBeenCalledTimes(1);

    mockGet.mockClear();
    expect(await refreshPlatformToken('facebook', 'acct-fb', { access_token: 'FB_ACCESS' } as never)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
    expect(last().refresh_status).not.toBe('CONNECTED');
  });

  it('a timeout returns null and is recorded as the timeout constant (never counts toward the reauth ceiling)', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }));

    expect(await refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never)).toBeNull();
    expect(last().last_refresh_error).toBe(REFRESH_TIMEOUT_ERROR);
    expect(mockSetToken).not.toHaveBeenCalled();
  });

  it('a provider refusal is recorded WITH its scrubbed text (never a silent null), and the token never leaks', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { error: { message: 'Error validating access token THREADS_ACCESS_SECRET', type: 'OAuthException', code: 190 } } },
    }));

    expect(await refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never)).toBeNull();
    const recorded = String(last().last_refresh_error ?? '');
    expect(recorded).toMatch(/Threads token refresh failed/);
    expect(recorded).not.toBe('refresh_returned_no_token');
    expect(JSON.stringify(dbWrites)).not.toContain('THREADS_ACCESS_SECRET');
    // nothing logged carries the token (the request URL / params are never logged)
    const logged = JSON.stringify([...logSpies.flatMap((x) => x.mock.calls)]);
    expect(logged).not.toContain('THREADS_ACCESS_SECRET');
    expect(mockSetToken).not.toHaveBeenCalled();
  });

  it.each([
    ['no access_token', { expires_in: 5183944 }],
    ['no expires_in', { access_token: 'NEW_THREADS_TOKEN' }],
    ['zero expires_in', { access_token: 'NEW_THREADS_TOKEN', expires_in: 0 }],
  ])('an incomplete provider answer (%s) is a recorded failure and stores nothing', async (_n, data) => {
    mockGet.mockResolvedValue({ data });
    expect(await refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never)).toBeNull();
    expect(String(last().last_refresh_error ?? '')).toMatch(/no usable token or expiry/);
    expect(mockSetToken).not.toHaveBeenCalled();
  });

  it.each(['linkedin', 'youtube', 'facebook'])('(c) control: a %s token with NO refresh token is still skipped (the exemption is Threads-only)', async (platform) => {
    expect(await refreshPlatformToken(platform, `acct-${platform}`, { access_token: 'OTHER_ACCESS' } as never)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockSetToken).not.toHaveBeenCalled();
    expect(last().refresh_status).toBeUndefined(); // a skip stamps only last_refresh_attempt_at
  });

  it('the provider issued a token but storing it failed: RefreshStateUnknownError reaches the caller, nothing recorded', async () => {
    mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', expires_in: 5183944 } });
    mockSetToken.mockRejectedValue(new Error('Failed to store token: write failed'));

    await expect(refreshPlatformToken('threads', 'acct-th', THREADS_TOKEN as never)).rejects.toBeInstanceOf(RefreshStateUnknownError);
    expect(lifecycle()).toHaveLength(0);
  });
});
