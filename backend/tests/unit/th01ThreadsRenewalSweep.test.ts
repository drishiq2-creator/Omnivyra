/**
 * TH-01 defect 1, the CRON path (CT 2026-12-12): the 10-minute sweep (refreshExpiringSocialAccountsForCompany) skipped
 * every account without a refresh token BEFORE reaching the dispatcher. A Threads token has none (the long-lived access
 * token itself is refreshed), so a Threads account was never renewed by the sweep and died at 60 days.
 *
 * Real sweep + real dispatcher + real refreshThreadsToken; HTTP, token storage and the DB seam are faked.
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockRecordOutcome = jest.fn(async () => true);
const mockGetToken = jest.fn();
const mockSetToken = jest.fn();
const mockGet = jest.fn();
const mockPost = jest.fn();
let accountRows: Array<{ id: string; platform: string }> = [];

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('axios', () => {
  const a = { get: (...x: unknown[]) => mockGet(...x), post: (...x: unknown[]) => mockPost(...x), isAxiosError: () => false };
  return { __esModule: true, default: a, ...a };
});
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({}) } }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: async () => ({ client_id: 'id', client_secret: 'sec' }) }));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: async (_k: string, fn: any) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: () => 'k' }));
jest.mock('../../auth/tokenRefreshCore', () => {
  const actual = jest.requireActual('../../auth/tokenRefreshCore');
  return { ...actual, recordRefreshOutcome: (...a: unknown[]) => (mockRecordOutcome as any)(...a) };
});
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  getToken: (...a: any[]) => mockGetToken(...a),
  setToken: (...a: any[]) => mockSetToken(...a),
  markSocialAccountNeedsReauth: (...a: any[]) => mockMarkNeedsReauth(...a),
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    if (table === 'user_company_roles') {
      return { select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [{ user_id: 'u-1' }] }) }) }) };
    }
    const chain: any = {
      select: () => chain, in: () => chain, eq: () => chain, or: () => chain,
      lt: () => Promise.resolve({ data: accountRows }),
      maybeSingle: async () => ({ data: null, error: null }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    };
    return chain;
  },
}));

import { refreshExpiringSocialAccountsForCompany } from '../../auth/tokenRefreshFlows';

const NEAR_EXPIRY = () => new Date(Date.now() + 5 * 60_000).toISOString();

beforeEach(() => {
  jest.clearAllMocks();
  mockSetToken.mockResolvedValue(undefined);
  // the stored shape of a Threads account: an access token, NO refresh token (threadsOAuthService persists refresh_token null)
  mockGetToken.mockResolvedValue({ access_token: 'THREADS_ACCESS_SECRET', expires_at: NEAR_EXPIRY(), token_type: 'Bearer' });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('TH-01 defect 1: the sweep renews a Threads account that has no refresh token', () => {
  it('a near-expiry Threads account is refreshed via th_refresh_token (not skipped), not parked, recorded as success', async () => {
    accountRows = [{ id: 'acct-th', platform: 'threads' }];
    mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', expires_in: 5183944 } });

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(s.refreshed).toBe(1);
    expect(s.skipped).toBe(0);
    expect(mockGet).toHaveBeenCalledWith('https://graph.threads.net/refresh_access_token', expect.objectContaining({
      params: { grant_type: 'th_refresh_token', access_token: 'THREADS_ACCESS_SECRET' },
    }));
    expect(mockSetToken).toHaveBeenCalledWith('acct-th', expect.objectContaining({ access_token: 'NEW_THREADS_TOKEN' }));
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(mockRecordOutcome).toHaveBeenCalledWith('acct-th', 'success', null);
  });

  it('(c) control: a near-expiry LinkedIn account with no refresh token is STILL skipped by the sweep (nothing sent, not parked)', async () => {
    accountRows = [{ id: 'acct-li', platform: 'linkedin' }];
    mockGetToken.mockResolvedValue({ access_token: 'LI_ACCESS', expires_at: NEAR_EXPIRY() });

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(s.skipped).toBe(1);
    expect(s.refreshed).toBe(0);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(mockRecordOutcome).not.toHaveBeenCalled();
  });

  it('(b) the provider issued a token but storing it failed: the sweep counts an error, parks NOTHING, records NO outcome (neither failed nor success)', async () => {
    accountRows = [{ id: 'acct-th', platform: 'threads' }];
    mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', expires_in: 5183944 } });
    mockSetToken.mockRejectedValue(new Error('Failed to store token: write failed'));

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(s.errors).toBe(1);
    expect(s.refreshed).toBe(0);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(mockRecordOutcome).not.toHaveBeenCalled();
    // one exchange in this run: the sweep itself never re-sends it
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});
