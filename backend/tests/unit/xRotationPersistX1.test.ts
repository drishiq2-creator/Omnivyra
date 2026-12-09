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
let mockUpdateRefused = false;
/** Refuse only the next N updates (NB-7). */
let mockRefuseNextUpdates = 0;
function table(name: string) {
  if (name !== 'social_accounts') throw new Error(`unexpected table ${name}`);
  let patch: Row | null = null;
  const api: any = {
    select: () => api,
    eq: () => api,
    update: (p: Row) => { patch = p; return api; },
    maybeSingle: async () => ({ data: { refresh_retry_count: account.refresh_retry_count }, error: null }),
    then: (res: any, rej: any) => {
      if (patch && mockRefuseNextUpdates > 0) { mockRefuseNextUpdates -= 1; return Promise.resolve({ data: null, error: { message: 'refused' } }).then(res, rej); }
      if (patch && mockUpdateRefused) return Promise.resolve({ data: null, error: { message: 'refused' } }).then(res, rej);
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
const OLD_TOKEN = { access_token: 'OLD-ACCESS', refresh_token: 'OLD-REFRESH', expires_at: '2000-01-01T00:00:00Z' };
/** Answers for successive getToken calls (the last one repeats). Default: the DB holds the same expired token. */
let mockTokenReads: Array<Row | null> = [OLD_TOKEN];
let mockTokenReadCount = 0;
jest.mock('../../auth/tokenStore', () => ({
  // NB-2: the refresh re-reads the token inside the lock; NB-c: it re-reads again before parking.
  getToken: async () => mockTokenReads[Math.min(mockTokenReadCount++, mockTokenReads.length - 1)],
  setToken: (...a: unknown[]) => mockSetToken(...a),
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/refreshLock', () => ({ withRefreshLock: (_k: string, fn: () => unknown) => fn() }));
jest.mock('../../auth/refreshAccountResolver', () => ({ buildXRefreshLockKey: (id: string) => `x:${id}` }));
jest.mock('axios', () => {
  const post = async () => ({ data: { access_token: 'NEW-ACCESS-SECRET', refresh_token: 'ROTATED-REFRESH-SECRET', expires_in: 7200 } });
  return { __esModule: true, default: { post }, post };
});

import { refreshTwitterTokenIfNeeded, refreshTwitterToken, RefreshStateUnknownError, recordRefreshOutcome, ROTATION_PERSIST_BACKOFF_MS } from '../../auth/tokenRefreshCore';

const X = { account_id: 'acc-1', access_token: 'OLD-ACCESS', refresh_token: 'OLD-REFRESH', token_expires_at: '2000-01-01T00:00:00Z' } as any;

beforeEach(() => {
  account = { refresh_retry_count: 0, is_active: true };
  mockTokenReads = [OLD_TOKEN]; mockTokenReadCount = 0; mockUpdateRefused = false;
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

describe('G pass (a) NB-c: re-read before parking; the outcome record is never silently lost', () => {
  const ROTATED = { access_token: 'NEW-ACCESS-SECRET', refresh_token: 'ROTATED-REFRESH-SECRET', expires_at: '2099-01-01T00:00:00Z' };
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('CRITICAL: every write "failed" but the row holds the rotated token (lost response) -> refreshed, NOT parked', async () => {
    setTokenFailures = 99;
    mockTokenReads = [OLD_TOKEN, ROTATED]; // inside the lock: old; the re-read after the failures: the rotated pair
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('refreshed');
    expect(account.is_active).toBe(true);
    expect(account.refresh_status).toBe('CONNECTED');
  });

  it('CRITICAL: the re-read is unreadable -> a retryable failure, NOT parked', async () => {
    setTokenFailures = 99;
    mockTokenReads = [OLD_TOKEN, null];
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('refresh_failed');
    expect(r.parkable).toBe(false); // round 2 NB-3: callers must not park on it
    expect(account.is_active).toBe(true);
    expect(account.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(account.last_refresh_error).toBe('rotation_persist_unverified');
  });

  it('CONTROL: the row still holds the OLD token -> parked as before (rotation_persist_failed)', async () => {
    setTokenFailures = 99;
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r.status).toBe('requires_reconnect');
    expect(account.is_active).toBe(false);
  });

  it('CRITICAL: a REFUSED outcome write is reported (REFRESH_OUTCOME_NOT_RECORDED) and returned as false, never silent', async () => {
    mockUpdateRefused = true;
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordRefreshOutcome('acc-1', 'requires_reconnect', 'invalid_grant')).resolves.toBe(false);
    expect(errSpy).toHaveBeenCalledWith('[tokenRefresh] REFRESH_OUTCOME_NOT_RECORDED', expect.stringContaining('"would_park":true'));
    mockUpdateRefused = false;
    await expect(recordRefreshOutcome('acc-1', 'success', null)).resolves.toBe(true);
  });
});

describe('G pass (a) round 2', () => {
  afterEach(() => { mockRefuseNextUpdates = 0; jest.restoreAllMocks(); });
  it('NB-3: the in-lock re-read failing -> refresh_failed with parkable:false', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockTokenReads = [null];
    const r = await refreshTwitterTokenIfNeeded(X);
    expect(r).toMatchObject({ status: 'refresh_failed', parkable: false });
  });
  it('NB-7: a refused SUCCESS record is retried once, so the old retry count does not survive', async () => {
    account.refresh_retry_count = 3;
    mockRefuseNextUpdates = 1;
    await expect(recordRefreshOutcome('acc-1', 'success', null)).resolves.toBe(true);
    expect(account.refresh_retry_count).toBe(0);
  });
});

describe('G pass (a) round 3 N2: the TokenObject API carries an unknown refresh state as a throw', () => {
  afterEach(() => jest.restoreAllMocks());
  it('CRITICAL: refreshTwitterToken throws RefreshStateUnknownError for parkable:false (never null = "rejected")', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockTokenReads = [null]; // the in-lock re-read fails
    await expect(refreshTwitterToken('acc-1', { access_token: 'OLD-ACCESS', refresh_token: 'OLD-REFRESH' } as any)).rejects.toBeInstanceOf(RefreshStateUnknownError);
  });
});
