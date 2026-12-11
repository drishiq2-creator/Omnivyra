/**
 * D2 — per-cycle refresh TIME budget (virality-e9). Because a refresh timeout no longer
 * consumes the reauth ceiling, an always-timing-out provider is refreshed every cycle;
 * the budget bounds the total refresh time one cycle can spend.
 *
 * Inputs: 5 posts whose tokens are expiring; each refresh takes 60 ms and returns null
 * (a timed-out refresh); budget 100 ms with a 50 ms reservation per refresh.
 * Expected: 2 refreshes start (100 -> 40 -> -20), the other 3 are DEFERRED - not
 * attempted, nothing recorded or parked - and a deferred proactive refresh still fetches
 * with the existing token; the next cycle (fresh budget) attempts them.
 *
 * CLOCK (CT 2026-12-11): the budget subtracts Date.now() elapsed time. This suite used to
 * sleep a REAL 60 ms per refresh, so on a loaded machine (~0.4 GB free) one refresh took
 * >100 ms and the cycle stopped after 1 call (SPARE-86 333e4e8c8: expected 2, received 1).
 * Date.now is now a virtual clock that only the mocked refresh advances: the budget
 * arithmetic is exact and independent of the machine's speed.
 */
const mockGetToken = jest.fn();
const mockRefresh = jest.fn();
const mockMarkNeedsReauth = jest.fn();
const mockGetScheduledPost = jest.fn();
const mockAdapterFetch = jest.fn();
jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: (...a: any[]) => mockGetToken(...a),
  isTokenExpiringSoon: (t: any) => Boolean(t?.__expiringSoon),
  markSocialAccountNeedsReauth: (...a: any[]) => mockMarkNeedsReauth(...a),
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: (...a: any[]) => mockRefresh(...a) }));
jest.mock('../../db/queries', () => ({ getScheduledPost: (...a: any[]) => mockGetScheduledPost(...a) }));
jest.mock('../../services/platformAdapters', () => ({
  getPlatformAdapter: () => ({ fetchComments: (...a: any[]) => mockAdapterFetch(...a) }),
}));
jest.mock('../../services/platformRegistryService', () => ({ getPlatformCategory: () => 'social' }));
jest.mock('../../services/engagementNormalizationService', () => ({ syncFromPostComments: jest.fn() }));
jest.mock('../../db/campaignVersionStore', () => ({ getLatestCampaignVersionByCampaignId: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => ({
    select: () => ({ eq: () => ({ eq: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) }),
    upsert: () => ({ select: async () => ({ data: [], error: null }) }),
  }),
}));
import { ProviderRequestError } from '../../services/engagement/providerRequestError';
import { ingestComments, createRefreshBudget, ingestRefreshBudgetMs, DEFAULT_INGEST_REFRESH_BUDGET_MS } from '../../services/engagementIngestionService';

let clock = 0;
const REFRESH_MS = 60;
/** A refresh that takes exactly `ms` of (virtual) time and returns null (timed out). */
const timedOutRefresh = (ms: number) => async () => { await Promise.resolve(); clock += ms; return null; };
beforeEach(() => {
  jest.clearAllMocks();
  clock = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  mockGetScheduledPost.mockImplementation(async (id: string) => ({ id, platform: 'linkedin', platform_post_id: `pp-${id}`, social_account_id: `acc-${id}`, campaign_id: null, user_id: null }));
  mockGetToken.mockResolvedValue({ access_token: 'old', refresh_token: 'r', is_active: true, __expiringSoon: true });
  mockRefresh.mockImplementation(timedOutRefresh(REFRESH_MS)); // a refresh that timed out
  mockAdapterFetch.mockResolvedValue({ elements: [] });
});
afterEach(() => jest.restoreAllMocks());

it('the default budget is 120 s and INGEST_REFRESH_BUDGET_MS overrides it', () => {
  expect(ingestRefreshBudgetMs({})).toBe(DEFAULT_INGEST_REFRESH_BUDGET_MS);
  expect(DEFAULT_INGEST_REFRESH_BUDGET_MS).toBe(120_000);
  expect(ingestRefreshBudgetMs({ INGEST_REFRESH_BUDGET_MS: '30000' })).toBe(30_000);
  expect(ingestRefreshBudgetMs({ INGEST_REFRESH_BUDGET_MS: 'nonsense' })).toBe(DEFAULT_INGEST_REFRESH_BUDGET_MS);
});

it.each(['0', '-5', '1.5', '12abc', 'nonsense'])(
  'INGEST_REFRESH_BUDGET_MS=%s (not a positive integer) falls back to the default and is logged - it can never mean "defer every refresh"',
  (value) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(ingestRefreshBudgetMs({ INGEST_REFRESH_BUDGET_MS: value })).toBe(DEFAULT_INGEST_REFRESH_BUDGET_MS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('INGEST_REFRESH_BUDGET_MS'), expect.objectContaining({ default_ms: 120_000 }));
    warn.mockRestore();
  },
);

it('N timing-out refreshes cannot push a cycle past its budget: the rest are deferred, not attempted', async () => {
  const budget = createRefreshBudget(100, 50);
  const results = [];
  for (const id of ['1', '2', '3', '4', '5']) results.push(await ingestComments(id, { refreshBudget: budget }));
  expect(mockRefresh).toHaveBeenCalledTimes(2);
  expect(budget.deferred).toBe(3);
  expect(budget.remainingMs).toBeLessThanOrEqual(0);
  // Refresh time spent (each refresh takes 60 ms) is bounded by the budget plus the
  // one refresh that started before it ran out: 2 x 60 = 120 <= 100 + 60.
  expect(mockRefresh.mock.calls.length * 60).toBeLessThanOrEqual(100 + 60);
  // A refresh that ran and failed reports refresh_failed (as before); deferred proactive
  // refreshes still fetch with the EXISTING token, so those posts succeed.
  expect(results.slice(0, 2).map((r) => r.failure)).toEqual(['refresh_failed', 'refresh_failed']);
  expect(results.slice(2).every((r) => r.success)).toBe(true);
  expect(mockAdapterFetch.mock.calls.every((c: any[]) => c[0].accessToken === 'old')).toBe(true);
  expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
});

it('CONTROL: the budget reads the clock - a refresh that takes 120 ms (> the 100 ms budget) leaves room for only 1', async () => {
  mockRefresh.mockImplementation(timedOutRefresh(120));
  const budget = createRefreshBudget(100, 50);
  for (const id of ['1', '2', '3']) await ingestComments(id, { refreshBudget: budget });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(budget.deferred).toBe(2);
  expect(budget.remainingMs).toBe(100 - 120);
});

it('the budget is exact on the virtual clock: 100 - 60 - 60 = -20 after the two refreshes', async () => {
  const budget = createRefreshBudget(100, 50);
  for (const id of ['1', '2', '3']) await ingestComments(id, { refreshBudget: budget });
  expect(mockRefresh).toHaveBeenCalledTimes(2);
  expect(budget.remainingMs).toBe(-20);
});

it('a deferred AUTH-failure refresh is not attempted and parks nothing: failure refresh_deferred', async () => {
  mockGetToken.mockResolvedValue({ access_token: 'old', refresh_token: 'r', is_active: true }); // not expiring
  mockAdapterFetch.mockRejectedValue(new ProviderRequestError({ provider: 'linkedin', status: 401, endpointCategory: 'comments' }));
  const spent = createRefreshBudget(0, 50);
  const r = await ingestComments('9', { refreshBudget: spent });
  expect(r).toMatchObject({ success: false, failure: 'refresh_deferred' });
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  expect(spent.deferred).toBe(1);
});

it('a deferred account is retried on the next cycle (a fresh budget)', async () => {
  const cycle1 = createRefreshBudget(0, 50);
  await ingestComments('7', { refreshBudget: cycle1 });
  expect(mockRefresh).not.toHaveBeenCalled();
  const cycle2 = createRefreshBudget(100, 50);
  await ingestComments('7', { refreshBudget: cycle2 });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(mockRefresh.mock.calls[0][1]).toBe('acc-7');
});

it('without a budget (other callers: API route, polling job) behaviour is unchanged: always refreshes', async () => {
  for (const id of ['1', '2', '3']) await ingestComments(id);
  expect(mockRefresh).toHaveBeenCalledTimes(3);
});
