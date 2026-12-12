/**
 * NB-2 (CT G review of 4647a362c, 2026-12-08): X refresh tokens are single-use. The refresh read the
 * refresh_token BEFORE taking the lock, so a worker that waited while another refreshed would spend
 * the already-rotated token: invalid_grant, and a healthy account parked for reconnect. Inside the
 * lock the token is now re-read. Fixtures only.
 */
let dbToken: Record<string, unknown> | null;
let getTokenThrows = false;
const outcomes: unknown[] = [];
jest.mock('../../auth/tokenStore', () => ({
  getToken: jest.fn(async () => { if (getTokenThrows) throw new Error('db down'); return dbToken; }),
  setToken: jest.fn(async () => undefined),
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => {
    let patch: Record<string, unknown> | null = null;
    const api: any = {
      select: () => api, eq: () => api,
      update: (p: Record<string, unknown>) => { patch = p; return api; },
      maybeSingle: async () => ({ data: { refresh_retry_count: 0 }, error: null }),
      then: (ok: any, ko: any) => { if (patch) outcomes.push(patch); return Promise.resolve({ data: null, error: null }).then(ok, ko); },
    };
    return api;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: async () => ({ client_id: 'id', client_secret: 'secret' }),
}));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: (_k: string, fn: () => unknown) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: (id: string) => `x:${id}` }));
const mockPost = jest.fn(async (..._a: unknown[]) => ({ data: { access_token: 'NEW-ACCESS', refresh_token: 'NEW-REFRESH', expires_in: 7200 } }));
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => mockPost(...a) }, post: (...a: unknown[]) => mockPost(...a) }));

import { refreshTwitterTokenIfNeeded } from '../../auth/tokenRefreshCore';

const PAST = '2000-01-01T00:00:00Z';
const FUTURE = () => new Date(Date.now() + 2 * 3600 * 1000).toISOString();
const STALE = { account_id: 'acc-1', access_token: 'STALE-ACCESS', refresh_token: 'SPENT-REFRESH', token_expires_at: PAST };
const sentRefreshToken = () => String((mockPost.mock.calls[0]?.[1] as URLSearchParams | undefined)?.get('refresh_token'));

beforeEach(() => { mockPost.mockClear(); outcomes.length = 0; getTokenThrows = false; dbToken = null; });

describe('NB-2: X refresh re-reads the token inside the lock', () => {
  it('CRITICAL: another worker already refreshed -> its token is returned, nothing is spent', async () => {
    const fresh = FUTURE();
    dbToken = { access_token: 'FRESH-ACCESS', refresh_token: 'FRESH-REFRESH', expires_at: fresh };
    const r = await refreshTwitterTokenIfNeeded(STALE);
    expect(r).toMatchObject({ status: 'still_valid', access_token: 'FRESH-ACCESS', refresh_token: 'FRESH-REFRESH', token_expires_at: fresh });
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('CRITICAL: still expired in the DB -> refreshes with the DB refresh token, never the stale one in hand', async () => {
    dbToken = { access_token: 'DB-ACCESS', refresh_token: 'DB-REFRESH', expires_at: PAST };
    const r = await refreshTwitterTokenIfNeeded(STALE);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(sentRefreshToken()).toBe('DB-REFRESH');
    expect(r.status).not.toBe('requires_reconnect');
  });

  it('CRITICAL: a failed re-read is transient: no provider call, never a reconnect', async () => {
    for (const mode of ['null', 'throws'] as const) {
      mockPost.mockClear(); outcomes.length = 0;
      dbToken = null; getTokenThrows = mode === 'throws';
      const r = await refreshTwitterTokenIfNeeded(STALE);
      expect(r.status).toBe('refresh_failed');
      expect(mockPost).not.toHaveBeenCalled();
      expect(JSON.stringify(outcomes)).not.toMatch(/REAUTH|requires_reconnect/i);
    }
  });

  it('CONTROL: a token that is not near expiry never reaches the lock or the provider', async () => {
    const r = await refreshTwitterTokenIfNeeded({ ...STALE, token_expires_at: FUTURE() });
    expect(r.status).toBe('still_valid');
    expect(mockPost).not.toHaveBeenCalled();
  });
});
