/**
 * 3E matrix (CT 12-12): social_accounts.granted_scopes stayed NULL/empty for Facebook and Instagram, because Meta's
 * token-exchange responses carry no `scope`. The granted set is read from Graph `GET /me/permissions` at connect.
 * Pinned here (fetchMetaGrantedScopes):
 *   - the call is GET /<version>/me/permissions with the token in the Authorization header, NEVER in the URL;
 *   - only status "granted" counts (declined / expired are not granted), deduped and sorted;
 *   - a READ FAILURE is never "no scopes": HTTP error, network error, malformed or empty body -> ok:false (the
 *     callback then writes nothing, keeping the previous value);
 *   - no token value is logged.
 */
import { fetchMetaGrantedScopes, META_PERMISSIONS_URL } from '../../auth/metaGrantedScopes';

const TOKEN = 'LONG-USER-TOKEN-SECRET-xyz';
const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

describe('fetchMetaGrantedScopes', () => {
  let logSpies: jest.SpyInstance[] = [];
  beforeEach(() => { logSpies = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m as 'log').mockImplementation(() => undefined)); });
  afterEach(() => { logSpies.forEach((s) => s.mockRestore()); });
  const logged = () => logSpies.flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c))).join('\n');

  it('GET /me/permissions on the pinned Graph version, token in the Authorization header and NOT in the URL', async () => {
    const f = jest.fn(async (_u: string, _i?: RequestInit) => okJson({ data: [{ permission: 'public_profile', status: 'granted' }] }));
    await fetchMetaGrantedScopes(TOKEN, f as never);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(META_PERMISSIONS_URL);
    expect(META_PERMISSIONS_URL).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/me\/permissions$/);
    expect(url).not.toContain(TOKEN);
    expect(url).not.toMatch(/access_token=/);
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('only "granted" counts; declined and expired do not; deduped and sorted', async () => {
    const f = jest.fn(async () => okJson({ data: [
      { permission: 'pages_show_list', status: 'granted' },
      { permission: 'instagram_basic', status: 'granted' },
      { permission: 'pages_manage_posts', status: 'declined' },
      { permission: 'ads_read', status: 'expired' },
      { permission: 'instagram_basic', status: 'granted' },
      { permission: 'public_profile', status: 'granted' },
    ] }));
    expect(await fetchMetaGrantedScopes(TOKEN, f as never)).toEqual({ ok: true, scopes: ['instagram_basic', 'pages_show_list', 'public_profile'] });
  });

  it('a READ FAILURE is never "no scopes": HTTP error, network error, malformed or empty body -> ok:false', async () => {
    const http = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 190 } }), text: async () => '' }));
    expect(await fetchMetaGrantedScopes(TOKEN, http as never)).toEqual({ ok: false, reason: 'http_400' });
    const net = jest.fn(async () => { throw new Error(`connect ECONNRESET ${TOKEN}`); });
    expect(await fetchMetaGrantedScopes(TOKEN, net as never)).toEqual({ ok: false, reason: 'network' });
    const noData = jest.fn(async () => okJson({ id: 'fb-user', name: 'x' }));
    expect(await fetchMetaGrantedScopes(TOKEN, noData as never)).toEqual({ ok: false, reason: 'malformed' });
    const badEntry = jest.fn(async () => okJson({ data: [{ permission: 42, status: 'granted' }] }));
    expect(await fetchMetaGrantedScopes(TOKEN, badEntry as never)).toEqual({ ok: false, reason: 'malformed' });
    // a valid token always has at least public_profile granted: an empty list is a failed read, not "nothing granted"
    const empty = jest.fn(async () => okJson({ data: [] }));
    expect(await fetchMetaGrantedScopes(TOKEN, empty as never)).toEqual({ ok: false, reason: 'empty' });
    const allDeclined = jest.fn(async () => okJson({ data: [{ permission: 'pages_show_list', status: 'declined' }] }));
    expect(await fetchMetaGrantedScopes(TOKEN, allDeclined as never)).toEqual({ ok: false, reason: 'empty' });
  });

  it('the Graph version is the same as metaAuthService.META_GRAPH_VERSION (read as text; that module loads the DB)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'auth', 'metaAuthService.ts'), 'utf8');
    const m = /export const META_GRAPH_VERSION = '(v\d+\.\d+)'/.exec(src);
    expect(m).not.toBeNull();
    expect(META_PERMISSIONS_URL).toBe(`https://graph.facebook.com/${m![1]}/me/permissions`);
  });

  it('an empty / missing token is refused without a request', async () => {
    const f = jest.fn();
    expect(await fetchMetaGrantedScopes('', f as never)).toEqual({ ok: false, reason: 'no_token' });
    expect(f).not.toHaveBeenCalled();
  });

  it('no token value is ever logged (including from a network error message that carries it)', async () => {
    await fetchMetaGrantedScopes(TOKEN, jest.fn(async () => { throw new Error(`boom ${TOKEN}`); }) as never);
    await fetchMetaGrantedScopes(TOKEN, jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => TOKEN })) as never);
    expect(logged()).not.toContain(TOKEN);
  });
});
