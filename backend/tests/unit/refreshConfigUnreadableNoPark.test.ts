/**
 * G pass (a) round 2 B-1 (2026-12-09): BL-2 made an unreadable platform_oauth_configs row THROW. The non-X
 * refreshers call the resolver, refreshPlatformToken's catch recorded 'failed' and returned null, and every caller
 * read null as "provider rejected": the sweep and the publish path PARKED the account (is_active=false) and the
 * retry count climbed. One config read blip disconnected every near-expiry YouTube / LinkedIn / TikTok / Reddit /
 * Pinterest / Spotify account: a read failure treated as a fact about the token.
 *
 * Now the config error is rethrown before anything is recorded: the sweep counts an error and parks nothing; publish
 * answers a retryable "temporarily unavailable" (not_sent) and parks nothing; no refresh outcome (and so no retry
 * count) is written. SCOPE (round 3 N1): the real tokenRefreshFlows sweep + refreshPlatformToken; the YouTube
 * refresher is a stand-in that calls the (fixture) resolver, the other platforms' refreshers are REAL. The publish path
 * is covered separately with the real refresher in publishRefreshConfigUnreadableReal.test.ts.
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockRecordOutcome = jest.fn(async () => true);
const mockGetToken = jest.fn();
let resolverThrows = false;
let accountRows: Array<{ id: string; platform: string }> = [];

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({}) } }));
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: async (p: string) => {
    if (resolverThrows) {
      const { PlatformOAuthConfigUnreadableError } = jest.requireActual('../../services/platformOauthConfigService');
      throw new PlatformOAuthConfigUnreadableError(p, 'read');
    }
    return { client_id: 'id', client_secret: 'sec' };
  },
}));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: async (_k: string, fn: any) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: () => 'k' }));
jest.mock('../../auth/tokenRefreshCore', () => {
  const actual = jest.requireActual('../../auth/tokenRefreshCore');
  return {
    ...actual,
    // The YouTube refresher's first act is the resolver call (tokenRefreshCore.ts refreshYouTubeToken).
    refreshYouTubeToken: async () => {
      const { getOAuthCredentialsForPlatform } = require('../../auth/oauthCredentialResolver');
      await getOAuthCredentialsForPlatform('youtube');
      return { access_token: 'new' };
    },
    recordRefreshOutcome: (...a: unknown[]) => (mockRecordOutcome as any)(...a),
  };
});
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  getToken: (...a: any[]) => mockGetToken(...a),
  setToken: jest.fn(),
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

beforeEach(() => {
  jest.clearAllMocks();
  resolverThrows = false;
  mockGetToken.mockResolvedValue({ access_token: 'a', refresh_token: 'r', expires_at: new Date(Date.now() + 60_000).toISOString() });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('sweep: an unreadable OAuth config never parks an account', () => {
  it.each(['youtube', 'pinterest', 'tiktok', 'reddit', 'spotify'])('CRITICAL: %s near expiry + config read error -> error counted, NOT parked, no outcome recorded', async (platform) => {
    accountRows = [{ id: `acct-${platform}`, platform }];
    resolverThrows = true;
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    // No 'failed' record = refresh_retry_count untouched.
    expect(mockRecordOutcome).not.toHaveBeenCalled();
  });
  it('CONTROL: a readable config refreshes and records success', async () => {
    accountRows = [{ id: 'acct-youtube', platform: 'youtube' }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(s.refreshed).toBe(1);
    expect(mockRecordOutcome).toHaveBeenCalledWith('acct-youtube', 'success', null);
  });
});
