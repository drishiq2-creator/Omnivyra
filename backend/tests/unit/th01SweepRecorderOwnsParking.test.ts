/**
 * TH-01 B1 + G round 2 (F1 / F3 / F4, CT 2026-12-12) on the token refresh sweep.
 *
 *   B1/F3  The sweep parked (markSocialAccountNeedsReauth -> is_active=false) on ANY null from refreshPlatformToken - a
 *          timeout or 5xx minutes before expiry disconnected a healthy account. A first fix parked only when
 *          refresh_status read PROVIDER_REAUTH_REQUIRED, but that status can be STALE (a lost recorder write, no
 *          refresher, a failed reset on reconnect). Now the sweep only COUNTS a null; parking belongs to the shared
 *          recorder, which sets is_active=false in the same write as PROVIDER_REAUTH_REQUIRED.
 *   F1     Failures while the token is still more than REFRESH_BUFFER_MS from expiry (the Threads 7-day window) do NOT
 *          consume the retry ceiling (recorded 'failed_early', like a timeout). Otherwise four 5xx in 40 minutes parked a
 *          live Threads token with days left. Inside the 15-minute window the ceiling binds as before.
 *   F4     Meta's real refusal of th_refresh_token is { error: { type: 'OAuthException', code: 190 } } (invalid or expired
 *          token: definite). refreshThreadsToken classifies it, so the recorder sees requires_reconnect (terminal).
 *   logs   The token travels as a documented GET query parameter: no log line and no stored error carries the axios
 *          config (url / params) or the token.
 *
 * Real sweep + real dispatcher + real refreshers + REAL recordRefreshOutcome; HTTP, token storage and the DB are faked.
 * The DB fake is one in-memory social_accounts table: what the recorder WRITES is what the sweep READS next tick.
 * The X branch is untouched (pinned by refreshCronQuarantine / refreshCronReadFailure).
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockSetToken = jest.fn();
const mockGet = jest.fn();
const mockPost = jest.fn();
type Row = Record<string, any> & { id: string; platform: string; token_expires_at: string; is_active: boolean };
let table: Record<string, Row> = {};
/** the recorder's social_accounts writes are refused (its outcome is NOT recorded for this attempt) */
let recorderWritesFail = false;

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
    const q: { eq: Record<string, unknown> } = { eq: {} };
    const chain: any = {
      select: () => chain, in: () => chain, or: () => chain,
      eq: (c: string, v: unknown) => { q.eq[c] = v; return chain; },
      lt: (_c: string, v: string) => Promise.resolve({
        data: Object.values(table).filter((r) => r.is_active && Date.parse(r.token_expires_at) < Date.parse(v)).map((r) => ({ ...r })),
        error: null,
      }),
      maybeSingle: async () => {
        const r = table[String(q.eq.id)];
        return { data: r ? { ...r } : null, error: null };
      },
      update: (patch: Record<string, unknown>) => ({
        eq: async (_c: string, id: string) => {
          if (recorderWritesFail && 'refresh_status' in patch) return { error: { message: 'write refused' } };
          if (table[id]) Object.assign(table[id], patch);
          return { error: null };
        },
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
const httpError = (status: number, data: unknown, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data }, ...extra });
/** Meta's refusal of an invalid / expired token (Graph error code 190). */
const meta190 = () => httpError(400, { error: { message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190, fbtrace_id: 'Ax1' } });
const row = (id: string, platform: string, extra: Record<string, unknown> = {}): Row =>
  ({ id, platform, token_expires_at: inMs(10 * MIN), is_active: true, refresh_status: 'CONNECTED', refresh_retry_count: 0, ...extra });
const put = (...rows: Row[]) => { for (const r of rows) table[r.id] = r; };
const sweep = () => refreshExpiringSocialAccountsForCompany('co-1');
let consoleSpies: jest.SpyInstance[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  table = {};
  recorderWritesFail = false;
  mockSetToken.mockResolvedValue(undefined);
  consoleSpies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => jest.restoreAllMocks());

describe('F3: the sweep never parks on a null - it counts; the recorder owns parking', () => {
  it('a YouTube TIMEOUT 10 minutes before expiry: counted, not parked, still selectable next tick', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1' }));
    mockPost.mockRejectedValue(timeoutError());

    const s = await sweep();

    expect(mockPost).toHaveBeenCalledTimes(1); // scenario exists: asked, recorded as a retryable timeout
    expect(table.yt.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(table.yt.last_refresh_error).toBe('refresh_timeout');
    expect(s).toMatchObject({ refreshed: 0, errors: 1 });
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('a YouTube 5xx inside 15 minutes below the ceiling: counted (retry 1), not parked', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1' }));
    mockPost.mockRejectedValue(httpError(503, { error: 'backend_error' }));

    const s = await sweep();

    expect(table.yt.refresh_retry_count).toBe(1);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('a STALE PROVIDER_REAUTH_REQUIRED + this attempt NOT recorded (write refused) + a timeout: NOT parked', async () => {
    const earlier = new Date(Date.now() - 60 * MIN).toISOString();
    put(row('yt', 'youtube', { refresh_token: 'R1', refresh_status: 'PROVIDER_REAUTH_REQUIRED', last_refresh_attempt_at: earlier }));
    mockPost.mockRejectedValue(timeoutError());
    recorderWritesFail = true;

    const s = await sweep();

    expect(mockPost).toHaveBeenCalledTimes(1); // scenario exists: asked, NOT recorded, the stale status still there
    expect(table.yt.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(table.yt.last_refresh_attempt_at).toBe(earlier);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('a STALE PROVIDER_REAUTH_REQUIRED + a recorded transient 5xx: NOT parked', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1', refresh_status: 'PROVIDER_REAUTH_REQUIRED' }));
    mockPost.mockRejectedValue(httpError(503, {}));

    await sweep();

    expect(table.yt.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(table.yt.is_active).toBe(true);
  });

  it('retries exhausted inside 15 minutes (5xx at retry 3 -> 4): the RECORDER parks it (is_active=false); the sweep calls no park', async () => {
    put(row('yt', 'youtube', { refresh_token: 'R1', refresh_retry_count: 3, refresh_status: 'REFRESH_FAILED_RETRYABLE' }));
    mockPost.mockRejectedValue(httpError(503, {}));

    const s = await sweep();

    expect(table.yt.refresh_retry_count).toBe(4);
    expect(table.yt.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(table.yt.is_active).toBe(false);
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });
});

describe('F1: failures more than 15 minutes from expiry never consume the retry ceiling', () => {
  it('FOUR consecutive Threads 5xx at T-6 days: still connected, retry count untouched, the real error recorded', async () => {
    put(row('th', 'threads', { token_expires_at: inMs(6 * DAY) }));
    mockGet.mockRejectedValue(httpError(500, { error: { message: 'An unknown error occurred', type: 'OAuthException', code: 1 } }));

    for (let i = 0; i < 4; i++) expect((await sweep()).errors).toBe(1);

    expect(mockGet).toHaveBeenCalledTimes(4); // scenario exists: four early attempts, each failed
    expect(table.th.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(table.th.refresh_retry_count).toBe(0);
    expect(String(table.th.last_refresh_error)).toContain('500');
    expect(table.th.last_refresh_error).not.toBe('refresh_timeout'); // not disguised as a timeout
    expect(table.th.is_active).toBe(true);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('control: four consecutive 5xx INSIDE 15 minutes still reach the ceiling and the recorder parks', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(httpError(500, {}));

    for (let i = 0; i < 4; i++) await sweep();

    expect(table.th.refresh_retry_count).toBe(4);
    expect(table.th.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(table.th.is_active).toBe(false);
  });
});

describe("F4: Meta's real refusal (OAuthException 190) is a definite rejection", () => {
  it('190 inside 15 minutes: recorded requires_reconnect -> PROVIDER_REAUTH_REQUIRED, the recorder parks it', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(meta190());

    const s = await sweep();

    expect(table.th.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(table.th.is_active).toBe(false);
    expect(table.th.refresh_retry_count).toBe(0); // terminal at once, not via the ceiling
    expect(s.errors).toBe(1);
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
  });

  it('190 in the 7-day window: also terminal (a revoked token cannot be renewed later)', async () => {
    put(row('th', 'threads', { token_expires_at: inMs(5 * DAY) }));
    mockGet.mockRejectedValue(meta190());

    await sweep();

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(table.th.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(table.th.is_active).toBe(false);
  });

  it('control: another OAuthException code (1, unknown error) is transient, not terminal', async () => {
    put(row('th', 'threads'));
    mockGet.mockRejectedValue(httpError(400, { error: { message: 'Please retry', type: 'OAuthException', code: 1 } }));

    await sweep();

    expect(table.th.refresh_status).toBe('REFRESH_FAILED_RETRYABLE');
    expect(table.th.is_active).toBe(true);
  });
});

describe('logs: the axios config (url with the token, params) never reaches a log line or the stored error', () => {
  it('a refusal whose error object carries config.url / config.params / request: none of it is logged or stored', async () => {
    put(row('th', 'threads'));
    const url = 'https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=ACCESS_th';
    mockGet.mockRejectedValue(httpError(400, { error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 } }, {
      config: { url, params: { grant_type: 'th_refresh_token', access_token: 'ACCESS_th' } },
      request: { path: '/refresh_access_token?grant_type=th_refresh_token&access_token=ACCESS_th' },
    }));

    await sweep();

    expect(table.th.refresh_status).toBe('PROVIDER_REAUTH_REQUIRED'); // scenario exists: the refusal was handled
    const logged = consoleSpies.flatMap((s) => s.mock.calls).map((c) => c.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')).join('\n');
    for (const leak of ['ACCESS_th', 'access_token=', 'refresh_access_token?']) {
      expect(logged).not.toContain(leak);
      expect(String(table.th.last_refresh_error ?? '')).not.toContain(leak);
      expect(String(table.th.last_provider_error ?? '')).not.toContain(leak);
    }
  });
});

describe('m3: the sweep matches the Threads platform case-insensitively, as the dispatcher does', () => {
  it("a 'Threads' row (no refresh token) is refreshed, not skipped", async () => {
    put(row('th', 'Threads'));
    mockGet.mockResolvedValue({ data: { access_token: 'NEW', expires_in: 5183944 } });
    expect(await sweep()).toMatchObject({ refreshed: 1, skipped: 0 });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("a 'Threads' row with 5 days left is renewed early", async () => {
    put(row('th', 'Threads', { token_expires_at: inMs(5 * DAY) }));
    mockGet.mockResolvedValue({ data: { access_token: 'NEW', expires_in: 5183944 } });
    expect(await sweep()).toMatchObject({ refreshed: 1 });
  });
});
