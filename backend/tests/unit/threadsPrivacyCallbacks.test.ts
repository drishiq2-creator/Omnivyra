/**
 * TH-01 Threads privacy callbacks (Deauthorize / Data Deletion / status). MOCKED:
 * in-memory database (routeAuthHarness) and the platform OAuth config row. The
 * signed_request shape follows Meta's documented format (HMAC-SHA256 over the
 * base64url payload with the app secret). No live call.
 */
import { createHmac } from 'crypto';
import { seed, invoke, rows, failTable, writeCalls, consumeRefusals } from '../helpers/routeAuthHarness';

jest.mock('@/config', () => ({ config: { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.omnivyra.com' } }));
jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
const mockConfig = jest.fn();
jest.mock('../../services/platformOauthConfigService', () => ({ getPlatformOAuthConfig: (...a: unknown[]) => mockConfig(...a) }));

import {
  parseThreadsSignedRequest,
  issueThreadsDeletionCode,
  verifyThreadsDeletionCode,
  getThreadsAppSecretForPrivacyCallback,
} from '../../services/threadsUserDataService';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const deauth = require('../../../pages/api/threads/deauthorize').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const deletion = require('../../../pages/api/threads/data-deletion').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const status = require('../../../pages/api/threads/data-deletion-status').default;

const SECRET = 'threads-app-secret';
const TH_USER = '25000000000000001';
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signed(payload: Record<string, unknown>, secret = SECRET): string {
  const p = b64(JSON.stringify(payload));
  return `${b64(createHmac('sha256', secret).update(p).digest())}.${p}`;
}
const nowS = () => Math.floor(Date.now() / 1000);
const good = () => signed({ algorithm: 'HMAC-SHA256', user_id: TH_USER, issued_at: nowS() });

const acct = (id: string, over: Record<string, unknown> = {}) => ({
  id, platform: 'threads', platform_user_id: TH_USER, user_id: 'u1', company_id: 'c1', is_active: true,
  access_token: 'enc-token', refresh_token: null, token_expires_at: '2027-01-01T00:00:00Z',
  granted_scopes: ['threads_basic'], account_name: 'Brand', username: 'brand.co', ...over,
});

beforeEach(() => {
  seed({
    social_accounts: [
      acct('th-1'),
      acct('th-2', { company_id: 'c2' }),
      acct('th-other', { platform_user_id: '25000000000000999' }), // another Threads person
      acct('ig-1', { platform: 'instagram' }), // same numeric id on another platform: out of scope
    ],
  });
  mockConfig.mockReset();
  mockConfig.mockResolvedValue({ platform: 'threads', client_id: 'th-app', client_secret: SECRET, enabled: true });
});

describe('signed_request verification (constant time, fail closed)', () => {
  it('accepts a fresh, correctly signed request', () => {
    expect(parseThreadsSignedRequest(good(), SECRET)).toEqual({ user_id: TH_USER, issued_at: expect.any(Number) });
  });
  it('refuses wrong secret (e.g. the Facebook app secret), stale, future, no issued_at, bad algorithm, bad id, junk', () => {
    expect(parseThreadsSignedRequest(good(), 'facebook-app-secret')).toBeNull();
    expect(parseThreadsSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: TH_USER, issued_at: nowS() - 2 * 86400 }), SECRET)).toBeNull();
    expect(parseThreadsSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: TH_USER, issued_at: nowS() + 3600 }), SECRET)).toBeNull();
    expect(parseThreadsSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: TH_USER }), SECRET)).toBeNull();
    expect(parseThreadsSignedRequest(signed({ algorithm: 'none', user_id: TH_USER, issued_at: nowS() }), SECRET)).toBeNull();
    expect(parseThreadsSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: '1 OR 1=1', issued_at: nowS() }), SECRET)).toBeNull();
    expect(parseThreadsSignedRequest('a.b.c', SECRET)).toBeNull();
    expect(parseThreadsSignedRequest(good(), '')).toBeNull();
  });
});

describe('privacy exception: the Threads secret is readable when the integration is DISABLED', () => {
  it('a disabled threads row still yields its secret; the facebook alias or no row does not', async () => {
    mockConfig.mockResolvedValue({ platform: 'threads', client_id: 'th-app', client_secret: SECRET, enabled: false });
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: true, secret: SECRET });
    // B-1: the read asks for the disabled row's credentials (SOCIAL-3E's privacy option).
    expect(mockConfig).toHaveBeenLastCalledWith('threads', { includeDisabledForPrivacyCallback: true });
    mockConfig.mockResolvedValue({ platform: 'facebook', client_id: 'fb', client_secret: 'fb-secret', enabled: true });
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: false, reason: 'not_configured' });
    mockConfig.mockResolvedValue(null);
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: false, reason: 'not_configured' });
    mockConfig.mockRejectedValue(new Error('db down'));
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: false, reason: 'lookup_failed' });
  });

  it('data deletion runs with the integration disabled', async () => {
    mockConfig.mockResolvedValue({ platform: 'threads', client_id: 'th-app', client_secret: SECRET, enabled: false });
    const r = await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    expect(r.status).toBe(200);
  });
});

describe('POST /api/threads/deauthorize', () => {
  it('parks exactly this person\'s Threads rows (all companies); nothing else; nothing deleted', async () => {
    const r = await invoke(deauth, { method: 'POST', body: { signed_request: good() } });
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(rows('social_accounts').map((a: any) => [a.id, a]));
    for (const id of ['th-1', 'th-2']) {
      expect(byId[id]).toMatchObject({ is_active: false, connection_state: 'DISCONNECTED', last_provider_error: 'threads_app_deauthorized' });
    }
    expect(byId['th-other'].is_active).toBe(true);
    expect(byId['ig-1'].is_active).toBe(true);
    expect(rows('social_accounts')).toHaveLength(4);
    expect(writeCalls(['social_accounts']).some((c: any) => c.op === 'delete')).toBe(false);
  });

  it('bad signature -> 401, nothing read or written; secret unavailable -> 503 (Meta retries)', async () => {
    let r = await invoke(deauth, { method: 'POST', body: { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: TH_USER, issued_at: nowS() }, 'wrong') } });
    expect(r.status).toBe(401);
    expect(writeCalls(['social_accounts'])).toHaveLength(0);
    mockConfig.mockResolvedValue(null);
    r = await invoke(deauth, { method: 'POST', body: { signed_request: good() } });
    expect(r.status).toBe(503);
    expect(writeCalls(['social_accounts'])).toHaveLength(0);
  });

  it('GET is refused', async () => {
    expect((await invoke(deauth, { method: 'GET' })).status).toBe(405);
  });
});

describe('POST /api/threads/data-deletion', () => {
  it('scrubs in place (no DELETE), verifies, and returns { url, confirmation_code } that the status page accepts', async () => {
    const r = await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    expect(r.status).toBe(200);
    const body = r.body as { url: string; confirmation_code: string };
    expect(body.url).toBe(`https://www.omnivyra.com/api/threads/data-deletion-status?code=${encodeURIComponent(body.confirmation_code)}`);
    expect(verifyThreadsDeletionCode(body.confirmation_code, SECRET)).toBe(true);

    const all = rows('social_accounts') as any[];
    expect(all).toHaveLength(4); // nothing deleted (FK cascade would wipe post history)
    for (const a of all.filter((x) => ['th-1', 'th-2'].includes(x.id))) {
      expect(a).toMatchObject({ is_active: false, access_token: '', refresh_token: null, token_expires_at: null, granted_scopes: [], username: null, account_name: 'Deleted at user request' });
      expect(a.platform_user_id).toMatch(/^deleted-[0-9a-f]{24}$/);
    }
    expect(all.find((x) => x.id === 'th-other')).toMatchObject({ access_token: 'enc-token', is_active: true });
    expect(all.find((x) => x.id === 'ig-1')).toMatchObject({ access_token: 'enc-token', platform_user_id: TH_USER });
    expect(writeCalls(['social_accounts']).some((c: any) => c.op === 'delete')).toBe(false);

    const s = await invoke(status, { method: 'GET', query: { code: body.confirmation_code } });
    expect(s.status).toBe(200);
    expect((s.body as any).status).toBe('completed');
  });

  it('is idempotent: a retry finds nothing left and still confirms', async () => {
    await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    const again = await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    expect(again.status).toBe(200);
    expect((again.body as any).confirmation_code).toEqual(expect.any(String));
  });

  it('a write failure answers 500 and issues NO confirmation code', async () => {
    failTable('social_accounts', 'update');
    const r = await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    expect(r.status).toBe(500);
    expect((r.body as any).confirmation_code).toBeUndefined();
    consumeRefusals();
  });

  it('never logs the Threads user id or token', async () => {
    const spies = [jest.spyOn(console, 'info'), jest.spyOn(console, 'error'), jest.spyOn(console, 'log'), jest.spyOn(console, 'warn')];
    await invoke(deletion, { method: 'POST', body: { signed_request: good() } });
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain(TH_USER);
    expect(logged).not.toContain('enc-token');
    spies.forEach((s) => s.mockRestore());
  });
});

describe('GET /api/threads/data-deletion-status', () => {
  it('unknown or forged code -> 404; a code signed with another secret does not verify', async () => {
    expect((await invoke(status, { method: 'GET', query: { code: 'abc-0123456789abcdef0123' } })).status).toBe(404);
    const foreign = issueThreadsDeletionCode('facebook-app-secret');
    expect((await invoke(status, { method: 'GET', query: { code: foreign } })).status).toBe(404);
  });
});
