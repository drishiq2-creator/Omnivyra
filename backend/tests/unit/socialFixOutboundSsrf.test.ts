/**
 * Native base gates (2026-12-10): scripts/check-outbound-ssrf.js (CI: typecheck-baseline.yml + predeploy) found two
 * raw dynamic-URL outbound calls on the social-fix line, both bypassing lib/security/safeFetch:
 *   - backend/auth/metaLongLivedToken.ts: the default fetchImpl was the raw global fetch.
 *   - backend/services/engagement/xEngagementIngestion.ts: xGet called an injected fetch with a caller-built URL, and
 *     the default was the raw global fetch.
 * After the fix: production paths default to safeFetch; xGet can only address api.x.com (it takes a path). The Meta
 * exchange keeps today's https GET unchanged (CT 12-10): moving its credentials out of the URL is PL-238, which needs
 * one live check on a test app first.
 */
const mockSafeFetch = jest.fn();
jest.mock('../../../lib/security/safeFetch', () => ({
  ...jest.requireActual('../../../lib/security/safeFetch'),
  safeFetch: (...a: unknown[]) => mockSafeFetch(...a),
}));

const emptyRows = (): any => {
  const c: any = {};
  for (const m of ['select', 'eq', 'not', 'order', 'in', 'is']) c[m] = () => c;
  c.limit = async () => ({ data: [], error: null });
  return c;
};
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => emptyRows() } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: () => emptyRows() }));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../../lib/redis/canonicalClient', () => ({ getStandaloneRedis: async () => { throw new Error('not used'); } }));
jest.mock('../../auth/tokenStore', () => ({ getToken: jest.fn() }));
jest.mock('../../auth/tokenRefreshCore', () => ({ refreshTwitterTokenIfNeeded: jest.fn() }));
jest.mock('../../services/jobRunner', () => ({ runJob: jest.fn() }));
jest.mock('../../services/engagementNormalizationService', () => ({
  resolveSource: jest.fn(), resolveAuthor: jest.fn(), resolveThread: jest.fn(), insertMessage: jest.fn(),
}));

import * as fs from 'fs';
import * as path from 'path';
import { exchangeForLongLivedMetaUserToken } from '../../auth/metaLongLivedToken';
import { ingestXMentions, X_API } from '../../services/engagement/xEngagementIngestion';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { scanSource } = require('../../../scripts/check-outbound-ssrf.js');
const REPO = path.resolve(__dirname, '../../..');

const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => mockSafeFetch.mockReset());

describe('outbound SSRF guard: the two social-fix call sites', () => {
  for (const rel of ['backend/auth/metaLongLivedToken.ts', 'backend/services/engagement/xEngagementIngestion.ts']) {
    it(`CRITICAL ${rel}: the repo scanner finds no raw dynamic-URL outbound call`, () => {
      expect(scanSource(fs.readFileSync(path.join(REPO, rel), 'utf8'))).toEqual([]);
    });
  }
});

describe('Meta long-lived token exchange', () => {
  const creds = { client_id: 'cid-123', client_secret: 'CSEC-SECRET-VALUE' };

  it('CRITICAL by default it goes through safeFetch (not the raw global fetch)', async () => {
    mockSafeFetch.mockResolvedValue(okJson({ access_token: 'L', expires_in: 100 }));
    const r = await exchangeForLongLivedMetaUserToken('SHORT-TOKEN-VALUE', creds);
    expect(r.ok).toBe(true);
    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
  });

  it('the request is unchanged: the same https GET to the Graph token endpoint (PL-238 moves the credentials later)', async () => {
    mockSafeFetch.mockResolvedValue(okJson({ access_token: 'L', expires_in: 100 }));
    await exchangeForLongLivedMetaUserToken('SHORT-TOKEN-VALUE', creds);
    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockSafeFetch.mock.calls[0];
    const u = new URL(String(url));
    expect(u.protocol).toBe('https:'); // safeFetch refuses credential query params only over plain http
    expect(`${u.origin}${u.pathname}`).toBe('https://graph.facebook.com/v22.0/oauth/access_token');
    expect(init?.method ?? 'GET').toBe('GET');
    expect(u.searchParams.get('grant_type')).toBe('fb_exchange_token');
    expect(u.searchParams.get('client_id')).toBe('cid-123');
    expect(u.searchParams.get('fb_exchange_token')).toBe('SHORT-TOKEN-VALUE');
  });

  it('CONTROL: a refused exchange is still ok:false with the status (behaviour unchanged)', async () => {
    const f = async () => ({ ok: false, status: 400, json: async () => ({}) });
    expect(await exchangeForLongLivedMetaUserToken('s', creds, f as any)).toEqual({ ok: false, httpStatus: 400 });
  });
});

describe('X ingestion transport', () => {
  const account = { id: 'acc-1', company_id: 'co-1', platform_user_id: '12345', granted_scopes: ['tweet.read', 'users.read'] } as any;

  it('CRITICAL by default the mentions read goes through safeFetch, to api.x.com', async () => {
    mockSafeFetch.mockResolvedValue(okJson({ data: [] }));
    expect(await ingestXMentions(account, 'tok')).toBe(0);
    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockSafeFetch.mock.calls[0];
    expect(String(url).startsWith(`${X_API}/users/12345/mentions?`)).toBe(true);
    expect(init?.headers?.Authorization).toBe('Bearer tok');
  });

  it('CONTROL: an injected transport still receives the api.x.com URL (tests keep their seam)', async () => {
    const urls: string[] = [];
    const f = async (url: string) => { urls.push(url); return okJson({ data: [] }) as any; };
    await ingestXMentions(account, 'tok', f as any);
    expect(urls).toHaveLength(1);
    expect(urls[0].startsWith(`${X_API}/users/12345/mentions?`)).toBe(true);
  });
});
