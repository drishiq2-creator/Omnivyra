/**
 * PL-265 (CT 2026-12-12, option A, with SOCIAL-3E's four conditions): the LEGACY YouTube comment read
 * (youtubeAdapter.fetchComments -> commentThreads, called by ingestComments through fetchCommentsWithAdapterFallback)
 * was the one native read left unmetered: it called youTubeGet directly, so polling spent Data API quota the ledger
 * never saw. Now:
 *   (1) ingestComments resolves the company for YOUTUBE ONLY (resolvePublishingOrganization: the post's own
 *       social_accounts.company_id) and threads it through the fallback into fetchComments;
 *   (2) the read goes through the metered seam: one debit under that company BEFORE each request;
 *       an unreadable company is 'tenant_unreadable' (retry), never the same as a missing one;
 *       a missing company is refused before any request ('tenant': YT_METER_NO_TENANT) - the accepted fail-closed
 *       behaviour change for a company-less YouTube row;
 *   (3) a meter refusal is rethrown by the fallback: the legacy direct fetcher is never tried;
 *   (4) the refusal is a typed failure kind: 'quota' (over a limit / the day exhausted) or 'quota_unknown' (ledger
 *       unreadable), never 'provider'.
 * MOCKED: the shared Redis client (a recording stub), global fetch, the token store, the scheduled-post read, the
 * company resolver and the TPIG gate (mode off). The YouTube adapter, the meter and the fallback are REAL. No network.
 */
const mockEvals: Array<{ keys: string[]; order: number }> = [];
let mockEvalImpl: () => Promise<unknown> = () => Promise.resolve(1);
let mockOrder = 0;
jest.mock('../../queue/bullmqClient', () => ({
  getSharedRedisClient: () => ({
    eval: (_script: string, nkeys: number, ...rest: string[]) => {
      mockEvals.push({ keys: rest.slice(0, nkeys), order: ++mockOrder });
      return mockEvalImpl();
    },
    set: async () => 'OK',
  }),
}));
const mockGetScheduledPost = jest.fn();
const mockGetToken = jest.fn(async (_id: string) => ({ access_token: 'tok', refresh_token: 'r', is_active: true }));
const mockResolveOrg = jest.fn();
const mockCategory = jest.fn((_p: string) => 'social');
const mockRefresh = jest.fn();
let mockFetchStatuses: number[] = [];
jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: (id: string) => mockGetToken(id),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: (...a: unknown[]) => mockRefresh(...a) }));
jest.mock('../../db/queries', () => ({ getScheduledPost: (...a: any[]) => mockGetScheduledPost(...a) }));
jest.mock('../../services/creator/publishingOrganizationResolver', () => {
  const actual = jest.requireActual('../../services/creator/publishingOrganizationResolver');
  return { ...actual, resolvePublishingOrganization: (i: unknown) => mockResolveOrg(i) };
});
jest.mock('../../services/tpig/integrationGate', () => ({
  socialProviderKey: (p: string) => p,
  integrationUseDecisionFor: async () => ({ use: true }),   // TPIG mode off (prod): the gate never resolves a company
}));
jest.mock('../../services/platformRegistryService', () => ({ getPlatformCategory: (p: string) => mockCategory(p) }));
jest.mock('../../services/engagementNormalizationService', () => ({ syncFromPostComments: jest.fn() }));
jest.mock('../../db/campaignVersionStore', () => ({ getLatestCampaignVersionByCampaignId: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => ({
    select: () => {
      const none = { data: null, error: null };
      const q: any = {
        eq: () => q, in: () => q, is: () => q, limit: () => q, order: () => q,
        maybeSingle: async () => none, single: async () => none, then: (res: (v: unknown) => void) => res({ data: [], error: null }),
      };
      return q;
    },
    upsert: () => {
      const done = { data: [], error: null };
      return { select: async () => done, then: (res: (v: unknown) => void) => res(done) };
    },
  }),
}));

import { ingestComments, ingestCommunityChannel } from '../../services/engagementIngestionService';
import { youtubeAdapter } from '../../services/platformAdapters/youtubeAdapter';
import { PublishingOrgReadError } from '../../services/creator/publishingOrganizationResolver';

const realFetch = global.fetch;
let fetchCalls: Array<{ url: string; order: number; auth: string | null }> = [];
const THREAD = {
  id: 'UgxThread1', snippet: { videoId: 'vid-1', totalReplyCount: 0, topLevelComment: { id: 'UgxThread1', snippet: {
    textDisplay: 'hello', authorDisplayName: 'Ann', authorChannelId: { value: 'UCann' }, likeCount: 1, publishedAt: '2026-12-10T10:00:00Z',
  } } },
};
let warn: jest.SpyInstance;
beforeEach(() => {
  mockEvals.length = 0; mockOrder = 0; fetchCalls = [];
  mockEvalImpl = () => Promise.resolve(1);
  mockGetToken.mockClear(); mockResolveOrg.mockReset(); mockRefresh.mockReset(); mockFetchStatuses = [];
  mockCategory.mockReset(); mockCategory.mockImplementation(() => 'social');
  mockResolveOrg.mockResolvedValue('co-1');
  mockGetScheduledPost.mockResolvedValue({ id: 'sp-1', platform: 'youtube', platform_post_id: 'vid-1', social_account_id: 'acct-1', campaign_id: null, user_id: null });
  (global as any).fetch = jest.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    fetchCalls.push({ url: String(url), order: ++mockOrder, auth: init?.headers?.Authorization ?? null });
    const status = mockFetchStatuses.shift() ?? 200;
    const body = status === 200 ? { items: [THREAD] }
      : { error: { code: status, message: 'Request had invalid authentication credentials.', errors: [{ reason: 'authError', domain: 'global' }] } };
    return { ok: status === 200, status, statusText: `S${status}`, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { warn.mockRestore(); });
afterAll(() => { (global as any).fetch = realFetch; });

const legacyFallbackLogged = () => warn.mock.calls.some((c) => String(c[0]).includes('adapter could not attempt fetch'));

describe('PL-265: the legacy YouTube comment read is metered under the post account company', () => {
  it('debits ONCE under the resolved company BEFORE the commentThreads request, and ingests', async () => {
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: true, ingested: 1 });
    expect(mockResolveOrg).toHaveBeenCalledWith({ socialAccountId: 'acct-1' });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toContain('/youtube/v3/commentThreads');
    expect(mockEvals).toHaveLength(1);
    expect(mockEvals[0].keys.some((k) => k.endsWith(':co-1'))).toBe(true);
    expect(mockEvals[0].order).toBeLessThan(fetchCalls[0].order);
  });

  it('a quota refusal (over a limit): failure quota, NO request, and the legacy fetcher is never tried', async () => {
    mockEvalImpl = () => Promise.resolve(0);
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, ingested: 0, failure: 'quota' });
    expect(r.error).toContain('YOUTUBE_QUOTA_REFUSED');
    expect(fetchCalls).toHaveLength(0);
    expect(legacyFallbackLogged()).toBe(false);
  });

  it('the day marked exhausted is also quota (a definite refusal)', async () => {
    mockEvalImpl = () => Promise.resolve(-1);
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, failure: 'quota' });
    expect(fetchCalls).toHaveLength(0);
  });

  it('an unreadable ledger: failure quota_unknown (fail closed), NO request', async () => {
    mockEvalImpl = () => Promise.reject(new Error('redis down'));
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, ingested: 0, failure: 'quota_unknown' });
    expect(fetchCalls).toHaveLength(0);
    expect(legacyFallbackLogged()).toBe(false);
  });

  it('a company-less YouTube row is refused before the read: failure tenant, no debit, no request (accepted fail-closed change)', async () => {
    mockResolveOrg.mockResolvedValue(null);
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, ingested: 0, failure: 'tenant' });
    expect(r.error).toContain('YT_METER_NO_TENANT');
    expect(mockEvals).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
    expect(legacyFallbackLogged()).toBe(false);
  });

  it('an UNREADABLE company is tenant_unreadable (retry), not tenant: no token read, no debit, no request', async () => {
    mockResolveOrg.mockRejectedValue(new PublishingOrgReadError('social_accounts', new Error('read failed')));
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, ingested: 0, failure: 'tenant_unreadable' });
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(mockEvals).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  it('3E N1: a read error from a SECOND module copy (name + code, not the same class) is still tenant_unreadable', async () => {
    const copy = Object.assign(new Error('Publishing organization could not be resolved: social_accounts read failed'),
      { name: 'PublishingOrgReadError', code: 'PUBLISHING_ORG_READ_FAILED' });
    mockResolveOrg.mockRejectedValue(copy);
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: false, ingested: 0, failure: 'tenant_unreadable' });
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
  });

  it('G C1: the auth retry (401 -> refresh -> retry) is metered too: TWO debits, both under the company, then success', async () => {
    mockFetchStatuses = [401, 200];
    mockRefresh.mockResolvedValue({ access_token: 'tok2', refresh_token: 'r2', is_active: true });
    const r = await ingestComments('sp-1');
    expect(r).toMatchObject({ success: true, ingested: 1 });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1].auth).toBe('Bearer tok2');   // the retry really used the refreshed token
    expect(mockEvals).toHaveLength(2);
    expect(mockEvals.every((e) => e.keys.some((k) => k.endsWith(':co-1')))).toBe(true);
    expect(mockEvals[1].order).toBeLessThan(fetchCalls[1].order);
  });

  it('CONTROL: a non-YouTube post never resolves the company here (youtube only)', async () => {
    mockGetScheduledPost.mockResolvedValue({ id: 'sp-2', platform: 'linkedin', platform_post_id: 'urn:li:share:1', social_account_id: 'acct-2', campaign_id: null, user_id: null });
    await ingestComments('sp-2');
    expect(mockResolveOrg).not.toHaveBeenCalled();
    expect(mockEvals).toHaveLength(0);
  });
});

describe('G m6: ingestCommunityChannel never reads YouTube unmetered', () => {
  // The channel path takes a CALLER-supplied organizationId; it is deliberately NOT used as the meter company (that would
  // let a caller choose who is charged). If YouTube were ever routed as 'community', the adapter refuses before any
  // debit or request.
  it('youtube routed as community: refused (YT_METER_NO_TENANT), no debit, no request', async () => {
    mockCategory.mockImplementation(() => 'community');
    const r = await ingestCommunityChannel('youtube', 'UCchan', 'tok', 'co-1');
    expect(r).toMatchObject({ success: false, ingested: 0 });
    expect(r.error).toContain('YT_METER_NO_TENANT');
    expect(mockEvals).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('PL-265: the adapter itself refuses a read with no company', () => {
  it('fetchComments without organizationId: YT_METER_NO_TENANT, no debit, no request', async () => {
    await expect(youtubeAdapter.fetchComments({ platformPostId: 'vid-9', accessToken: 'tok' }))
      .rejects.toMatchObject({ name: 'YouTubeMeterNoTenantError', code: 'YT_METER_NO_TENANT' });
    expect(mockEvals).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });
});
