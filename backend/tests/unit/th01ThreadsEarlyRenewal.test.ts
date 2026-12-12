/**
 * TH-01 sweep risk 2 (CT GO 2026-12-12): Threads early renewal.
 *
 * The sweep only looked at tokens expiring inside REFRESH_BUFFER_MS (15 min). A Threads token that is not renewed
 * before it expires can NEVER be renewed (Meta: refresh needs an unexpired token at least 24h old), so a 15-minute
 * window gave a Threads account one or two attempts before it was dead. Threads tokens are now renewed once fewer
 * than 7 days remain AND the token is at least 24h old. Every other platform keeps its 15-minute window unchanged.
 *
 * Real sweep + real dispatcher + real refreshThreadsToken; HTTP, token storage and the DB seam are faked. The DB
 * fake honours the .lt('token_expires_at', cutoff) bound, so the windows are exercised, not assumed.
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockRecordOutcome = jest.fn(async () => true);
const mockGetToken = jest.fn();
const mockSetToken = jest.fn();
const mockGet = jest.fn();
const mockPost = jest.fn();
type Row = { id: string; platform: string; token_expires_at: string; refresh_token?: string | null; last_successful_refresh_at?: string | null };
let rows: Row[] = [];
/** every social_accounts read: its select list and its .lt bound */
let reads: Array<{ select: string; ltColumn?: string; ltValue?: string }> = [];
/** reads (by index) that fail */
let failingReads = new Set<number>();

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
    const read: { select: string; ltColumn?: string; ltValue?: string } = { select: '' };
    const chain: any = {
      select: (s: string) => { read.select = s; reads.push(read); return chain; },
      in: () => chain, eq: () => chain, or: () => chain,
      lt: (col: string, v: string) => {
        read.ltColumn = col; read.ltValue = v;
        if (failingReads.has(reads.indexOf(read))) return Promise.resolve({ data: null, error: { message: 'read failed' } });
        return Promise.resolve({ data: rows.filter((r) => Date.parse(r.token_expires_at) < Date.parse(v)) });
      },
      maybeSingle: async () => ({ data: null, error: null }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    };
    return chain;
  },
}));

import { refreshExpiringSocialAccountsForCompany, REFRESH_BUFFER_MS } from '../../auth/tokenRefreshFlows';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const agoMs = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  reads = [];
  failingReads = new Set();
  mockSetToken.mockResolvedValue(undefined);
  mockGetToken.mockImplementation(async (id: string) => {
    const r = rows.find((x) => x.id === id);
    return { access_token: `ACCESS_${id}`, refresh_token: r?.refresh_token ?? undefined, expires_at: r?.token_expires_at, token_type: 'Bearer' };
  });
  mockGet.mockResolvedValue({ data: { access_token: 'NEW_THREADS_TOKEN', expires_in: 5183944 } });
  mockPost.mockResolvedValue({ data: { access_token: 'NEW_OTHER', refresh_token: 'R2', expires_in: 3600 } });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const threadsRefreshCalls = () => mockGet.mock.calls.filter((c) => c[0] === 'https://graph.threads.net/refresh_access_token');

describe('TH-01: a Threads token is renewed with fewer than 7 days left (and at least 24h old)', () => {
  it('5 days left, last renewed 30 days ago: the sweep renews it, once, records success, parks nothing', async () => {
    rows = [{ id: 'th-5d', platform: 'threads', token_expires_at: inMs(5 * DAY), last_successful_refresh_at: agoMs(30 * DAY) }];

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(threadsRefreshCalls()).toHaveLength(1);
    expect(threadsRefreshCalls()[0][1]).toMatchObject({ params: { grant_type: 'th_refresh_token', access_token: 'ACCESS_th-5d' } });
    expect(mockSetToken).toHaveBeenCalledWith('th-5d', expect.objectContaining({ access_token: 'NEW_THREADS_TOKEN' }));
    expect(s).toMatchObject({ refreshed: 1, errors: 0 });
    expect(mockRecordOutcome).toHaveBeenCalledWith('th-5d', 'success', null);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('never renewed by the sweep (no last_successful_refresh_at): renewed - the 60-day long-lived token is then >= 53 days old', async () => {
    rows = [{ id: 'th-new', platform: 'threads', token_expires_at: inMs(6 * DAY), last_successful_refresh_at: null }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(threadsRefreshCalls()).toHaveLength(1);
    expect(s.refreshed).toBe(1);
  });

  it('renewed less than 24h ago: NOT sent (Meta refuses a token younger than 24h)', async () => {
    rows = [{ id: 'th-young', platform: 'threads', token_expires_at: inMs(5 * DAY), last_successful_refresh_at: agoMs(2 * HOUR) }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(threadsRefreshCalls()).toHaveLength(0);
    expect(s).toMatchObject({ refreshed: 0, errors: 0 });
  });

  it('8 days left: not yet renewed', async () => {
    rows = [{ id: 'th-8d', platform: 'threads', token_expires_at: inMs(8 * DAY), last_successful_refresh_at: agoMs(52 * DAY) }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(threadsRefreshCalls()).toHaveLength(0);
    expect(s).toMatchObject({ checked: 0, refreshed: 0 });
  });

  it('a Threads token inside the 15-minute window is renewed exactly ONCE (not twice via both windows)', async () => {
    rows = [{ id: 'th-10m', platform: 'threads', token_expires_at: inMs(10 * 60_000), last_successful_refresh_at: agoMs(60 * DAY) }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(threadsRefreshCalls()).toHaveLength(1);
    expect(s).toMatchObject({ checked: 1, refreshed: 1 });
  });

  it('an early renewal that comes back null (a timeout) counts an error and does NOT park: days remain on a live token', async () => {
    rows = [{ id: 'th-5d', platform: 'threads', token_expires_at: inMs(5 * DAY), last_successful_refresh_at: agoMs(30 * DAY) }];
    mockGet.mockRejectedValue(Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }));

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(threadsRefreshCalls()).toHaveLength(1);
    expect(s).toMatchObject({ refreshed: 0, errors: 1 });
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('the early-renewal read failing is VISIBLE (errors++), and the 15-minute sweep of every platform still runs', async () => {
    rows = [
      { id: 'yt-10m', platform: 'youtube', token_expires_at: inMs(10 * 60_000), refresh_token: 'R1' },
      { id: 'th-5d', platform: 'threads', token_expires_at: inMs(5 * DAY), last_successful_refresh_at: agoMs(30 * DAY) },
    ];
    failingReads = new Set([1]); // the second social_accounts read (the Threads window)

    const s = await refreshExpiringSocialAccountsForCompany('co-1');

    expect(s.errors).toBe(1);
    expect(s.refreshed).toBe(1); // youtube
    expect(threadsRefreshCalls()).toHaveLength(0);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });
});

describe('control: every other platform keeps its 15-minute window, byte-unchanged', () => {
  it('the main read is unchanged (same select list, cutoff = now + REFRESH_BUFFER_MS) and stays the FIRST read', async () => {
    const before = Date.now();
    await refreshExpiringSocialAccountsForCompany('co-1');
    const after = Date.now();
    expect(reads[0].select).toBe('id, platform, token_expires_at, refresh_token');
    expect(reads[0].ltColumn).toBe('token_expires_at');
    const cutoff = Date.parse(reads[0].ltValue!);
    expect(cutoff).toBeGreaterThanOrEqual(before + REFRESH_BUFFER_MS);
    expect(cutoff).toBeLessThanOrEqual(after + REFRESH_BUFFER_MS);
  });

  it.each(['youtube', 'linkedin', 'facebook', 'instagram', 'tiktok'])('%s with 5 days left is NOT renewed early (no provider call)', async (platform) => {
    rows = [{ id: `${platform}-5d`, platform, token_expires_at: inMs(5 * DAY), refresh_token: 'R1', last_successful_refresh_at: agoMs(30 * DAY) }];
    const s = await refreshExpiringSocialAccountsForCompany('co-1');
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(s).toMatchObject({ checked: 0, refreshed: 0, errors: 0 });
  });

  it('youtube inside 15 minutes is still renewed as before (and an empty answer is counted, parked only if terminal: B1)', async () => {
    rows = [{ id: 'yt-10m', platform: 'youtube', token_expires_at: inMs(10 * 60_000), refresh_token: 'R1' }];
    expect(await refreshExpiringSocialAccountsForCompany('co-1')).toMatchObject({ refreshed: 1 });
    jest.clearAllMocks();
    mockPost.mockResolvedValue({ data: {} });
    // this fake records no refresh_status, so the outcome is not terminal: counted, not parked (park cases: th01SweepParksOnlyOnRejection)
    expect(await refreshExpiringSocialAccountsForCompany('co-1')).toMatchObject({ refreshed: 0, errors: 1 });
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });
});
