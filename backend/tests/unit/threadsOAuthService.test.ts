/**
 * TH-01 Threads OAuth service. MOCKED: global fetch and the platform OAuth config
 * are replaced; provider bodies are fixtures from developers.facebook.com/documentation/
 * threads/get-started/* and reference/debug (read 2026-12-09). No live call.
 */
const mockGetConfig = jest.fn();
jest.mock('../../services/platformOauthConfigService', () => ({ getPlatformOAuthConfig: (...a: unknown[]) => mockGetConfig(...a) }));

import {
  THREADS_OAUTH_SCOPES,
  buildThreadsAuthorizeUrl,
  cleanThreadsCode,
  completeThreadsConnection,
  idFromRawJson,
  resolveThreadsAppCredentials,
} from '../../services/threadsOAuthService';

const CREDS = { clientId: '1234567890', clientSecret: 'app-secret' };
const calls: Array<{ url: string; method: string; body: string }> = [];
let queue: Array<{ status: number; raw: string }> = [];

beforeEach(() => {
  calls.length = 0;
  queue = [];
  mockGetConfig.mockReset();
  (global as any).fetch = jest.fn((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: String(init?.body ?? '') });
    const r = queue.shift();
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return Promise.resolve({ ok: r.status < 300, status: r.status, text: async () => r.raw } as unknown as Response);
  });
});

// user_id 2^53+1: JSON.parse turns it into 9007199254740992 (the trap idFromRawJson avoids).
const BIG_ID = '9007199254740993';
const happy = (scopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies']) => [
  { status: 200, raw: `{"access_token":"THshort","token_type":"bearer","user_id":${BIG_ID}}` },
  { status: 200, raw: '{"access_token":"THlong","token_type":"bearer","expires_in":5183944}' },
  { status: 200, raw: JSON.stringify({ data: { type: 'USER', is_valid: true, scopes, user_id: BIG_ID } }).replace(`"${BIG_ID}"`, BIG_ID) },
  { status: 200, raw: `{"id":"${BIG_ID}","username":"brand.co","name":"Brand Co","threads_profile_picture_url":"https://cdn/x.jpg"}` },
];

describe('credentials: only an enabled platform_oauth_configs row OF PLATFORM threads', () => {
  it('refuses a missing row, the aliased facebook row, and a disabled row', async () => {
    mockGetConfig.mockResolvedValue(null);
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_NOT_CONFIGURED' });
    mockGetConfig.mockResolvedValue({ platform: 'facebook', client_id: 'fb', client_secret: 's', enabled: true });
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_SHARES_FACEBOOK_CONFIG' });
    mockGetConfig.mockResolvedValue({ platform: 'threads', client_id: 'th', client_secret: 's', enabled: false });
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_DISABLED' });
  });
  it('control: an enabled threads row resolves', async () => {
    mockGetConfig.mockResolvedValue({ platform: 'threads', client_id: 'th', client_secret: 's', enabled: true });
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: true, credentials: { clientId: 'th', clientSecret: 's' } });
  });
});

describe('authorize URL and code handling', () => {
  it('uses threads.com/oauth/authorize with comma-separated threads_* scopes and the state', () => {
    const u = new URL(buildThreadsAuthorizeUrl({ clientId: 'th', redirectUri: 'https://www.omnivyra.com/api/auth/threads/callback', state: 's.sig' }));
    expect(u.origin + u.pathname).toBe('https://threads.com/oauth/authorize');
    expect(u.searchParams.get('scope')).toBe(THREADS_OAUTH_SCOPES.join(','));
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('redirect_uri')).toBe('https://www.omnivyra.com/api/auth/threads/callback');
    expect(u.searchParams.get('state')).toBe('s.sig');
    expect(THREADS_OAUTH_SCOPES.every((s) => s.startsWith('threads_'))).toBe(true);
  });
  it('strips the "#_" suffix and reads big numeric ids as text', () => {
    expect(cleanThreadsCode('AQBx#_')).toBe('AQBx');
    expect(cleanThreadsCode('AQBx')).toBe('AQBx');
    expect(idFromRawJson(`{"user_id":${BIG_ID}}`, 'user_id')).toBe(BIG_ID);
    expect(String(JSON.parse(`{"u":${BIG_ID}}`).u)).not.toBe(BIG_ID); // the trap idFromRawJson avoids
    expect(idFromRawJson('{"user_id":"42"}', 'user_id')).toBe('42');
    expect(idFromRawJson('{"user_id":42}', 'id')).toBeNull();
  });
});

describe('completeThreadsConnection', () => {
  it('exchanges, extends, verifies granted scopes and identity, and returns the long-lived token', async () => {
    queue = happy();
    const c = await completeThreadsConnection({ code: 'CODE#_', redirectUri: 'https://r/cb', credentials: CREDS });
    expect(c).toMatchObject({
      accessToken: 'THlong',
      threadsUserId: BIG_ID,
      username: 'brand.co',
      grantedScopes: ['threads_basic', 'threads_content_publish', 'threads_manage_replies', 'threads_read_replies'],
    });
    expect(Date.parse(c.expiresAt)).toBeGreaterThan(Date.now() + 59 * 86400_000);
    expect(calls[0]).toMatchObject({ url: 'https://graph.threads.net/oauth/access_token', method: 'POST' });
    expect(calls[0].body).toContain('code=CODE&');
    expect(calls[0].body).toContain('grant_type=authorization_code');
    expect(calls[1].url).toContain('/access_token?grant_type=th_exchange_token');
    expect(calls[2].url).toContain('/v1.0/debug_token?access_token=TH%7C1234567890%7Capp-secret&input_token=THlong');
  });

  it('stores only the scopes Threads reports as granted (a partial grant stays partial)', async () => {
    queue = happy(['threads_basic', 'threads_content_publish']);
    const c = await completeThreadsConnection({ code: 'c', redirectUri: 'r', credentials: CREDS });
    expect(c.grantedScopes).toEqual(['threads_basic', 'threads_content_publish']);
  });

  it.each([
    ['token invalid', (q: any[]) => { q[2] = { status: 200, raw: '{"data":{"is_valid":false,"scopes":["threads_basic"]}}' }; }, 'THREADS_TOKEN_INVALID'],
    ['scopes unreadable', (q: any[]) => { q[2] = { status: 200, raw: '{"data":{"is_valid":true}}' }; }, 'THREADS_SCOPES_UNREADABLE'],
    ['threads_basic not granted', (q: any[]) => { q[2] = { status: 200, raw: '{"data":{"is_valid":true,"scopes":["threads_content_publish"]}}' }; }, 'THREADS_SCOPE_MISSING'],
    ['debug_token refused', (q: any[]) => { q[2] = { status: 400, raw: '{"error":{"message":"The App_id in the input_token did not match the Viewing App"}}' }; }, 'THREADS_TOKEN_INSPECTION_FAILED'],
    ['code already used', (q: any[]) => { q[0] = { status: 400, raw: '{"error_type":"OAuthException","code":400,"error_message":"Matching code was not found or was already used"}' }; }, 'THREADS_CODE_EXCHANGE_FAILED'],
    ['long-lived missing expiry', (q: any[]) => { q[1] = { status: 200, raw: '{"access_token":"THlong"}' }; }, 'THREADS_LONG_LIVED_EXCHANGE_FAILED'],
    ['profile is another user', (q: any[]) => { q[3] = { status: 200, raw: '{"id":"999","username":"x"}' }; }, 'THREADS_IDENTITY_MISMATCH'],
  ])('refuses when %s', async (_n, mutate, code) => {
    const q = happy();
    mutate(q);
    queue = q;
    await expect(completeThreadsConnection({ code: 'c', redirectUri: 'r', credentials: CREDS })).rejects.toMatchObject({ code });
  });

  it('never puts the secret or tokens in an error message', async () => {
    const q = happy();
    q[1] = { status: 400, raw: '{"error":{"message":"bad access_token THshort for app-secret"}}' };
    queue = q;
    const err: any = await completeThreadsConnection({ code: 'c', redirectUri: 'r', credentials: CREDS }).catch((e) => e);
    expect(err.code).toBe('THREADS_LONG_LIVED_EXCHANGE_FAILED');
    expect(err.message).not.toContain('app-secret');
    expect(err.message).not.toContain('THshort');
    expect(err.message).toContain('[REDACTED]');
  });
});

describe('CT G review 2026-12-10 (NB-2, NB-6)', () => {
  it('NB-2: a config READ failure is "unreadable", not "not configured"', async () => {
    mockGetConfig.mockRejectedValue(Object.assign(new Error('platform_oauth_configs read failed'), { name: 'PlatformOAuthConfigUnreadableError' }));
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_CONFIG_UNREADABLE' });
  });

  it('NB-6: a transport error that echoes the URL never carries the secret or token', async () => {
    const q = happy();
    queue = [q[0]];
    const realFetch = (global as any).fetch;
    (global as any).fetch = jest.fn((url: string, init?: RequestInit) =>
      String(url).includes('th_exchange_token')
        ? Promise.reject(new Error(`request to ${url} failed, reason: ECONNRESET`))
        : realFetch(url, init));
    const err: any = await completeThreadsConnection({ code: 'c', redirectUri: 'r', credentials: CREDS }).catch((e) => e);
    expect(err.code).toBe('THREADS_LONG_LIVED_EXCHANGE_UNREACHABLE');
    expect(err.message).not.toContain('app-secret');
    expect(err.message).not.toContain('THshort');
  });
});

describe('CT G N-5: a Super-Admin-disabled Threads app says DISABLED', () => {
  it('a disabled row as the real service returns it (blank credentials, B-3) -> THREADS_APP_DISABLED, not NOT_CONFIGURED', async () => {
    mockGetConfig.mockResolvedValue({ platform: 'threads', client_id: '', client_secret: '', auth_url: null, token_url: null, scopes: [], enabled: false });
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_DISABLED' });
  });
  it('control: an enabled row with blank credentials is NOT_CONFIGURED', async () => {
    mockGetConfig.mockResolvedValue({ platform: 'threads', client_id: '', client_secret: '', enabled: true });
    expect(await resolveThreadsAppCredentials()).toEqual({ ok: false, code: 'THREADS_APP_NOT_CONFIGURED' });
  });
});
