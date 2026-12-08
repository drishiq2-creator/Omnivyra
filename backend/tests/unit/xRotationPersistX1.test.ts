/**
 * X-1 / PL-207: X invalidates the old refresh_token the moment it issues a new one.
 * If storing the rotated token failed, the code fell into the generic catch
 * ("failed"), leaving the dead token in the DB to be retried into invalid_grant.
 *
 * Now: the write is retried; if it still fails the account is recorded as needing
 * a reconnect (rotation_persist_failed), never "refreshed", and no token value is
 * logged. All values are fixtures.
 */
type Row = Record<string, any>;
let account: Row;
function table(name: string) {
  if (name !== 'social_accounts') throw new Error(`unexpected table ${name}`);
  let patch: Row | null = null;
  const api: any = {
    select: () => api,
    eq: () => api,
    update: (p: Row) => { patch = p; return api; },
    maybeSingle: async () => ({ data: { refresh_retry_count: account.refresh_retry_count }, error: null }),
    then: (res: any, rej: any) => {
      if (patch) Object.assign(account, patch);
      return Promise.resolve({ data: null, error: null }).then(res, rej);
    },
  };
  return api;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => table(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: async () => ({ client_id: 'id', client_secret: 'secret' }),
}));
let setTokenFailures = 0;
const mockSetToken = jest.fn(async (..._a: unknown[]) => {
  if (setTokenFailures > 0) { setTokenFailures -= 1; throw new Error('Failed to store token: row contains (ROTATED-REFRESH-SECRET)'); }
});
jest.mock('../../auth/tokenStore', () => ({
  // NB-2: the refresh re-reads the token inside the lock; the DB holds the same expired token.
  getToken: async () => ({ access_token: 'OLD-ACCESS', refresh_token: 'OLD-REFRESH', expires_at: '2000-01-01T00:00:00Z' }),
  setToken: (...a: unknown[]) => mockSetToken(...a),
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: (_k: string, fn: () => unknown) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: (id: string) => `x:${id}` }));
jest.mock('axios', () => {
  const post = async () => ({ data: { access_token: 'NEW-ACCESS-SECRET', refresh_token: 'ROTATED-REFRESH-SECRET', expires_in: 7200 } });
  return { __esModule: true, default: { post }, post };
});

import { refreshTwitterTokenIfNeeded, ROTATION_PERSIST_BACKOFF_MS } from '../../auth/tokenRefreshCore';

const X = { account_id: 'acc-1', access_token: 'OLD-ACCESS', refresh_token: 'OLD-REFRESH', token_expires_at: '2000-01-01T00:00:00Z' } as any;

beforeEach(() => {
  account = { refresh_retry_count: 0, is_active: true };
  mockSetToken.mockClear();
  setTokenFailures = 0;
  ROTATION_PERSIST_BACKOFF_MS.splice(0, ROTATION_PERSIST_BACKOFF_MS.length, 1, 1); // keep the test fast
});

describe('X rotated refresh token persistence', () => {
  it('CONTROL: a normal refresh stores the rotated token once and reports refreshed', async () => {
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('refreshed');
    expect(mockSetToken).toHaveBeenCalledTimes(1);
    expect((mockSetToken.mock.calls[0] as any[])[1]).toMatchObject({ refresh_token: 'ROTATED-REFRESH-SECRET' });
    expect(account.refresh_status).not.toBe('PROVIDER_REAUTH_REQUIRED');
  });

  it('a transient store failure is retried and the rotated token is kept', async () => {
    setTokenFailures = 2;
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('refreshed');
    expect(mockSetToken).toHaveBeenCalledTimes(3);
  });

  it('CRITICAL: when the store keeps failing the account is recorded as needing a reconnect, never "refreshed"', async () => {
    setTokenFailures = 99;
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('requires_reconnect');
    expect(mockSetToken).toHaveBeenCalledTimes(3);
    expect(account).toMatchObject({ refresh_status: 'PROVIDER_REAUTH_REQUIRED', last_refresh_error: 'rotation_persist_failed' });
    const logged = JSON.stringify([...errSpy.mock.calls, ...warnSpy.mock.calls]);
    for (const secret of ['ROTATED-REFRESH-SECRET', 'NEW-ACCESS-SECRET', 'OLD-REFRESH']) expect(logged).not.toContain(secret);
    errSpy.mockRestore();
    warnSpy.mockRestore();
  });
});
