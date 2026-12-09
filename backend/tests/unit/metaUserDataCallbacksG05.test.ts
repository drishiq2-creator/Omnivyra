/**
 * G-05: Meta Deauthorize + Data Deletion callbacks (required before App Mode Live for
 * other businesses). signed_request = base64url(HMAC-SHA256(payload, app secret)) "."
 * base64url(payload). Pinned:
 *   - verification is fail-closed (no secret, wrong secret, tampered payload, wrong
 *     algorithm, malformed) and touches nothing on refusal; secret lookup failure → 503;
 *   - deletion covers EXACTLY the four documented tables, leaves other people's data
 *     and other users' rows alone, is idempotent, and answers { url, confirmation_code };
 *   - the status URL verifies the code; nothing logs the Facebook id or a token.
 * In-memory DB (routeAuthHarness). All values are fixtures.
 */
import { createHmac } from 'crypto';
import { seed, rows, writeCalls } from '../helpers/routeAuthHarness';

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
/** G pass (a) NB-d: when set, the deletion VERIFICATION read of meta_oauth_connections answers [] (rows not read back). */
let mockHideVerifiedConnections = false;
jest.mock('../../db/supabaseClient', () => {
  const m = require('../helpers/routeAuthHarness').supabaseModule();
  const from = m.supabase.from.bind(m.supabase);
  const supabase = Object.create(m.supabase);
  supabase.from = (t: string) => {
    const q = from(t);
    if (t !== 'meta_oauth_connections') return q;
    const select = q.select.bind(q);
    q.select = (cols: string, ...rest: unknown[]) => {
      if (mockHideVerifiedConnections && String(cols).includes('user_access_token')) {
        const empty: any = { in: () => empty, eq: () => empty, then: (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko) };
        return empty;
      }
      return select(cols, ...rest);
    };
    return q;
  };
  return { ...m, supabase };
});
// B-2: inject ONE write failure at a chosen step (the harness can only fail a whole table/op).
let mockFailWrite: ((table: string) => boolean | 'silent') | null = null;
jest.mock('../../db/writeOwner', () => {
  const real = require('../helpers/routeAuthHarness').writeOwnerModule();
  const failing = () => {
    const b: any = {};
    for (const m of ['update', 'delete', 'insert', 'upsert', 'eq', 'in', 'select']) b[m] = () => b;
    b.then = (ok: any, ko: any) => Promise.resolve({ data: null, error: b.silent ? null : { message: 'injected' } }).then(ok, ko);
    return b;
  };
  return {
    ...real,
    ownedDbTable: (t: string) => {
      const f = mockFailWrite ? mockFailWrite(t) : false;
      if (!f) return real.ownedDbTable(t);
      const b = failing();
      b.silent = f === 'silent'; // reports success, writes nothing
      return b;
    },
  };
});
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../config/getCanonicalAppUrl', () => ({ getCanonicalAppUrl: () => 'https://www.omnivyra.com' }));
let mockSecret: string | null = 'fake-facebook-app-secret';
let mockLookupThrows = false;
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async () => {
    if (mockLookupThrows) throw new Error('read failed');
    return mockSecret ? { client_id: 'cid', client_secret: mockSecret, source: 'test' } : null;
  }),
  // 2026-12-09: the privacy callbacks resolve the secret through this (works for a DISABLED row too).
  getMetaAppSecretForPrivacyCallback: jest.fn(async () => {
    if (mockLookupThrows) throw new Error('read failed');
    return mockSecret;
  }),
}));

import {
  parseMetaSignedRequest,
  verifyDeletionConfirmationCode,
  issueDeletionConfirmationCode,
} from '../../services/metaUserDataService';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const deauthorize = require('../../../pages/api/meta/deauthorize').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const dataDeletion = require('../../../pages/api/meta/data-deletion').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const deletionStatus = require('../../../pages/api/meta/data-deletion-status').default;

const SECRET = 'fake-facebook-app-secret';
const FB_USER = '1029384756';
const OTHER_FB_USER = '5647382910';
const U1 = 'omni-user-1';
const U2 = 'omni-user-2';
const CO = 'co-1';

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signed(payload: Record<string, unknown>, secret = SECRET): string {
  // Meta always sends issued_at (NB-6 requires it); a test that wants it absent or stale says so.
  const full = 'issued_at' in payload ? payload : { ...payload, issued_at: Math.floor(Date.now() / 1000) };
  const p = b64url(Buffer.from(JSON.stringify(full)));
  return `${b64url(createHmac('sha256', secret).update(p).digest())}.${p}`;
}

function seedWorld() {
  seed({
    social_accounts: [
      { id: 'fb-1', user_id: U1, company_id: CO, platform: 'facebook', platform_user_id: FB_USER, account_name: 'Jane Person', username: 'jane', access_token: 'enc(page)', page_access_token: 'enc(page)', is_active: true, linked_page_id: 'p1' },
      { id: 'ig-1', user_id: U1, company_id: CO, platform: 'instagram', platform_user_id: '1784100000001', account_name: '@brand', username: 'brand', access_token: 'enc(page)', ig_user_token: 'enc(ig-user)', is_active: true, linked_page_id: 'p1', meta_connection_id: 'mc-1' },
      // B-1: the Facebook PAGE row (platform_user_id = the Page id) and a row linked only by meta_connection_id.
      { id: 'fbp-1', user_id: U1, company_id: CO, platform: 'facebook', platform_user_id: 'page-111', account_name: 'Brand Page', access_token: 'enc(pagetok)', page_access_token: 'enc(pagetok)', is_active: true, meta_connection_id: 'mc-1' },
      { id: 'wa-1', user_id: U1, company_id: CO, platform: 'whatsapp', platform_user_id: 'waba-1', account_name: 'Brand WA', access_token: 'enc(wa)', is_active: true, meta_connection_id: 'mc-1' },
      // Same Omnivyra user, ANOTHER Facebook login (mc-3) in the same company: not this person's.
      { id: 'ig-3', user_id: U1, company_id: CO, platform: 'instagram', platform_user_id: '1784100000003', account_name: '@thirdbrand', access_token: 'enc(third)', is_active: true, linked_page_id: 'p3', meta_connection_id: 'mc-3' },
      { id: 'th-1', user_id: U1, company_id: CO, platform: 'threads', platform_user_id: 'th-9', account_name: 'Threads via @brand', access_token: 'enc(page)', is_active: true, linked_page_id: 'p1', linked_ig_business_id: '1784100000001' },
      // Untouched: another person's Facebook login in the same company, and this user's LinkedIn.
      { id: 'fb-2', user_id: U2, company_id: CO, platform: 'facebook', platform_user_id: OTHER_FB_USER, account_name: 'Other Person', access_token: 'enc(other)', page_access_token: 'enc(other)', is_active: true },
      { id: 'ig-2', user_id: U2, company_id: CO, platform: 'instagram', platform_user_id: '1784100000002', account_name: '@otherbrand', access_token: 'enc(other-page)', is_active: true, linked_page_id: 'p2' },
      { id: 'li-1', user_id: U1, company_id: CO, platform: 'linkedin', platform_user_id: 'li-77', account_name: 'Jane on LinkedIn', access_token: 'enc(li)', is_active: true },
    ],
    meta_oauth_connections: [
      { id: 'mc-1', user_id: U1, company_id: CO, fb_user_id: FB_USER, user_access_token: 'enc(user)', connection_state: 'CONNECTED' },
      { id: 'mc-2', user_id: U2, company_id: CO, fb_user_id: OTHER_FB_USER, user_access_token: 'enc(other)', connection_state: 'CONNECTED' },
      { id: 'mc-3', user_id: U1, company_id: CO, fb_user_id: '7777777777', user_access_token: 'enc(third)', connection_state: 'CONNECTED' },
    ],
    community_ai_platform_tokens: [
      { id: 'ct-fb', organization_id: CO, connected_by_user_id: U1, platform: 'facebook', access_token: 'enc(u)' },
      { id: 'ct-ig', organization_id: CO, connected_by_user_id: U1, platform: 'instagram', access_token: 'enc(u)' },
      { id: 'ct-li', organization_id: CO, connected_by_user_id: U1, platform: 'linkedin', access_token: 'enc(li)' },
      { id: 'ct-other', organization_id: CO, connected_by_user_id: U2, platform: 'facebook', access_token: 'enc(o)' },
    ],
    post_comments: [{ id: 'pc-1', scheduled_post_id: 'sp-1', platform: 'facebook', author_name: 'A commenter', content: 'hi' }],
  });
}

async function call(handler: any, method: string, body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) {
  const out = { status: 0, body: undefined as any, headers: {} as Record<string, unknown> };
  const res: any = {
    status(c: number) { out.status = c; return this; },
    json(b: unknown) { out.body = b; return this; },
    send(b: unknown) { out.body = b; return this; },
    setHeader(k: string, v: unknown) { out.headers[k] = v; return this; },
  };
  await handler({ method, body, query, headers: {} }, res);
  return out;
}
const sa = (id: string) => rows('social_accounts').find((r) => r.id === id)!;

beforeEach(() => { seedWorld(); mockSecret = SECRET; mockLookupThrows = false; });

describe('parseMetaSignedRequest: fail closed', () => {
  const good = signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER });
  it('CONTROL: a correctly signed request verifies', () => {
    expect(parseMetaSignedRequest(good, SECRET)).toMatchObject({ user_id: FB_USER });
  });
  it('M9: with the secret unset, a request signed with the EMPTY key is refused (no "" secret is ever accepted)', () => {
    const forgedWithEmptyKey = signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }, '');
    expect(parseMetaSignedRequest(forgedWithEmptyKey, '')).toBeNull();
    expect(parseMetaSignedRequest(forgedWithEmptyKey, undefined)).toBeNull();
    expect(parseMetaSignedRequest(forgedWithEmptyKey, null)).toBeNull();
  });
  it('M9 (route): secret unset + a request signed with the EMPTY key -> 401 and nothing is touched', async () => {
    mockSecret = null;
    const before = JSON.stringify(rows('social_accounts'));
    const r = await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }, '') });
    expect(r.status).toBe(401);
    expect(JSON.stringify(rows('social_accounts'))).toBe(before);
  });
  it('NB-6: issued_at is required and must be fresh (no indefinite replay)', () => {
    const nowS = Math.floor(Date.now() / 1000);
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER, issued_at: nowS - 60 }), SECRET)).not.toBeNull(); // control
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER, issued_at: undefined }), SECRET)).toBeNull();
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER, issued_at: '1' }), SECRET)).toBeNull();
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER, issued_at: nowS - 25 * 3600 }), SECRET)).toBeNull();
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER, issued_at: nowS + 3600 }), SECRET)).toBeNull();
  });
  it('refuses: no secret, wrong secret, tampered payload, wrong algorithm, malformed, no user', () => {
    expect(parseMetaSignedRequest(good, '')).toBeNull();
    expect(parseMetaSignedRequest(good, undefined)).toBeNull();
    expect(parseMetaSignedRequest(good, 'other-secret')).toBeNull();
    const [sig] = good.split('.');
    expect(parseMetaSignedRequest(`${sig}.${b64url(Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: OTHER_FB_USER })))}`, SECRET)).toBeNull();
    expect(parseMetaSignedRequest(signed({ algorithm: 'NONE', user_id: FB_USER }), SECRET)).toBeNull();
    expect(parseMetaSignedRequest('no-dot', SECRET)).toBeNull();
    expect(parseMetaSignedRequest(signed({ algorithm: 'HMAC-SHA256' }), SECRET)).toBeNull();
    expect(parseMetaSignedRequest(undefined, SECRET)).toBeNull();
  });
});

describe('POST /api/meta/data-deletion', () => {
  it('CRITICAL: deletes exactly the documented data for this person and answers { url, confirmation_code }', async () => {
    const r = await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    expect(r.status).toBe(200);
    expect(typeof r.body.confirmation_code).toBe('string');
    expect(r.body.url).toBe(`https://www.omnivyra.com/api/meta/data-deletion-status?code=${encodeURIComponent(r.body.confirmation_code)}`);
    for (const id of ['fb-1', 'ig-1', 'th-1', 'fbp-1', 'wa-1']) {
      const row = sa(id);
      expect(row).toMatchObject({ is_active: false, access_token: '', page_access_token: null, ig_user_token: null, threads_token: null, username: null, account_name: 'Deleted at user request', connection_state: 'DISCONNECTED' });
      expect(String(row.platform_user_id)).toMatch(/^deleted-[0-9a-f]{24}$/);
    }
    // B-1: the connection is SCRUBBED in place, never deleted (prod FK cascades to the company's accounts/posts/DMs).
    const mc1 = rows('meta_oauth_connections').find((r) => r.id === 'mc-1')!;
    expect(mc1).toMatchObject({ user_access_token: '', connection_state: 'DISCONNECTED' });
    expect(String(mc1.fb_user_id)).toMatch(/^deleted-[0-9a-f]{24}$/);
    expect(rows('community_ai_platform_tokens').map((r) => r.id).sort()).toEqual(['ct-li', 'ct-other']);
  });

  it('CRITICAL B-1: nothing in social_accounts or meta_oauth_connections is deleted (the FK cascade never runs)', async () => {
    const counts = () => [rows('social_accounts').length, rows('meta_oauth_connections').length];
    const before = counts();
    const r = await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    expect(r.status).toBe(200);
    expect(counts()).toEqual(before);
    expect(writeCalls(['social_accounts', 'meta_oauth_connections']).filter((c) => c.op === 'delete')).toEqual([]);
    // control: writes did happen on both tables
    expect(writeCalls(['social_accounts']).length).toBeGreaterThan(0);
    expect(writeCalls(['meta_oauth_connections']).length).toBeGreaterThan(0);
  });

  it('CRITICAL B-1: a row tied to ANOTHER Meta connection of the same user is untouched', async () => {
    await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    expect(sa('ig-3')).toMatchObject({ platform_user_id: '1784100000003', access_token: 'enc(third)', is_active: true });
    expect(rows('meta_oauth_connections').find((r) => r.id === 'mc-3')).toMatchObject({ fb_user_id: '7777777777', user_access_token: 'enc(third)' });
  });

  describe('CRITICAL B-2: a failure part-way never strands data; the retry finishes and only then says completed', () => {
    const body = () => ({ signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    const assertAllScrubbed = () => {
      for (const id of ['fb-1', 'ig-1', 'th-1', 'fbp-1', 'wa-1']) expect(sa(id)).toMatchObject({ is_active: false, access_token: '', ig_user_token: null, page_access_token: null });
      expect(String(rows('meta_oauth_connections').find((r) => r.id === 'mc-1')!.fb_user_id)).toMatch(/^deleted-/);
      expect(rows('community_ai_platform_tokens').map((r) => r.id).sort()).toEqual(['ct-li', 'ct-other']);
    };
    const failNth = (table: string, n: number) => { let k = 0; mockFailWrite = (t) => t === table && ++k === n; };
    afterEach(() => { mockFailWrite = null; });

    it('G (a) NB-d: connection rows NOT READ BACK by the verification (empty answer) -> 500, no code', async () => {
      mockHideVerifiedConnections = true;
      try {
        const r = await call(dataDeletion, 'POST', body());
        expect(r.status).toBe(500);
        expect(r.body?.confirmation_code).toBeUndefined();
      } finally { mockHideVerifiedConnections = false; }
    });

    it('a write that reports success but changes nothing is caught by the verification: 500, no code', async () => {
      let k = 0;
      mockFailWrite = (t) => (t === 'social_accounts' && ++k === 5 ? 'silent' : false); // the anchor scrub
      const r = await call(dataDeletion, 'POST', body());
      expect(r.status).toBe(500);
      expect(r.body?.confirmation_code).toBeUndefined();
      expect(sa('fb-1').access_token).toBe('enc(page)'); // control: the silent no-op really left it
    });

    for (const [label, table, n] of [
      ['the 2nd social_accounts scrub', 'social_accounts', 2],
      ['the last social_accounts scrub (an anchor)', 'social_accounts', 5],
      ['the connector-token delete', 'community_ai_platform_tokens', 1],
      ['the connection scrub', 'meta_oauth_connections', 1],
    ] as const) {
      it(`fails at ${label}: 500 with no code, then the retry completes everything`, async () => {
        failNth(table, n);
        const r1 = await call(dataDeletion, 'POST', body());
        expect(r1.status).toBe(500);
        expect(r1.body?.confirmation_code).toBeUndefined();
        mockFailWrite = null;
        const r2 = await call(dataDeletion, 'POST', body());
        expect(r2.status).toBe(200);
        expect(typeof r2.body.confirmation_code).toBe('string');
        assertAllScrubbed();
      });
    }
  });

  it("CRITICAL: another person's rows, this user's other platforms and commenters' data are untouched", async () => {
    await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    expect(sa('fb-2')).toMatchObject({ platform_user_id: OTHER_FB_USER, access_token: 'enc(other)', is_active: true });
    expect(sa('li-1')).toMatchObject({ platform_user_id: 'li-77', access_token: 'enc(li)', is_active: true });
    // Same company, ANOTHER person's Instagram (derived from their own Facebook login): untouched.
    expect(sa('ig-2')).toMatchObject({ platform_user_id: '1784100000002', access_token: 'enc(other-page)', is_active: true });
    expect(rows('post_comments')).toHaveLength(1);
  });

  it('idempotent: a repeat succeeds and changes nothing more', async () => {
    const body = { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) };
    await call(dataDeletion, 'POST', body);
    const snapshot = JSON.stringify(rows('social_accounts'));
    const r2 = await call(dataDeletion, 'POST', body);
    expect(r2.status).toBe(200);
    expect(JSON.stringify(rows('social_accounts'))).toBe(snapshot);
  });

  it('refusals touch nothing: bad signature → 401, secret unset → 401, lookup failure → 503', async () => {
    const before = JSON.stringify([rows('social_accounts'), rows('meta_oauth_connections'), rows('community_ai_platform_tokens')]);
    expect((await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }, 'wrong') })).status).toBe(401);
    expect((await call(dataDeletion, 'POST', {})).status).toBe(401);
    mockSecret = null;
    expect((await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) })).status).toBe(401);
    mockSecret = SECRET;
    mockLookupThrows = true;
    expect((await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) })).status).toBe(503);
    expect(JSON.stringify([rows('social_accounts'), rows('meta_oauth_connections'), rows('community_ai_platform_tokens')])).toBe(before);
  });

  it('logs carry no Facebook id, name or token', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    await call(dataDeletion, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    await call(deauthorize, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: OTHER_FB_USER }) });
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(logged).toContain('user_ref'); // control: something was logged
    for (const pii of [FB_USER, OTHER_FB_USER, 'Jane Person', 'enc(page)', SECRET]) expect(logged).not.toContain(pii);
    spies.forEach((s) => s.mockRestore());
  });
});

describe('POST /api/meta/deauthorize', () => {
  it("parks this person's Meta connections only; tokens stay (deletion is a separate request)", async () => {
    const r = await call(deauthorize, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }) });
    expect(r.status).toBe(200);
    for (const id of ['fb-1', 'ig-1', 'th-1']) expect(sa(id)).toMatchObject({ is_active: false, connection_state: 'DISCONNECTED', last_provider_error: 'meta_app_deauthorized' });
    expect(sa('fb-2').is_active).toBe(true);
    expect(sa('li-1').is_active).toBe(true);
    expect(rows('meta_oauth_connections').find((c) => c.id === 'mc-1')!.connection_state).toBe('DISCONNECTED');
    expect(rows('meta_oauth_connections').find((c) => c.id === 'mc-2')!.connection_state).toBe('CONNECTED');
  });
  it('a bad signature → 401 and nothing changes; GET → 405', async () => {
    expect((await call(deauthorize, 'POST', { signed_request: signed({ algorithm: 'HMAC-SHA256', user_id: FB_USER }, 'wrong') })).status).toBe(401);
    expect(sa('fb-1').is_active).toBe(true);
    expect((await call(deauthorize, 'GET')).status).toBe(405);
  });
});

describe('GET /api/meta/data-deletion-status', () => {
  it('a code we issued reads as completed; anything else is not recognised', async () => {
    const code = issueDeletionConfirmationCode(SECRET);
    expect(verifyDeletionConfirmationCode(code, SECRET)).toBe(true);
    const ok = await call(deletionStatus, 'GET', {}, { code });
    expect(ok.status).toBe(200);
    expect(String(ok.body)).toContain('Data deletion completed');
    const forged = await call(deletionStatus, 'GET', {}, { code: issueDeletionConfirmationCode('other-secret') });
    expect(forged.status).toBe(404);
    expect((await call(deletionStatus, 'GET', {}, { code: 'nonsense' })).status).toBe(404);
  });
});
