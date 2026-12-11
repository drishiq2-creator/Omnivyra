/**
 * 5b-pre (SOCIAL-3E, red list APPROVED by CT 2026-12-11): where the native YouTube meter is WIRED.
 *
 *   R7  the DEFAULT read seam of every native YouTube read (uploads: channels + playlistItems; comment threads per video
 *       and channel-wide; replies) debits the ledger under the account's company BEFORE the request; an injected
 *       o.read is still used as given (tests); fetchYouTubeCommentReplies takes a REQUIRED companyId (no default).
 *   R8  youtubeConnector reply: metered once BEFORE providerRequest under action.organization_id (CT D1) - so a failed
 *       send still counts (over-counts: the safe direction); with a tenant, a ledger failure never changes the send
 *       (C2); with NO tenant the reply is refused BEFORE any request (CT D2 / YT-01): success:false
 *       YOUTUBE_METER_NO_TENANT, zero requests, an error-level log.
 *   R8b the legacy youtubeAdapter.replyToComment (NO production caller) refuses before any request:
 *       YOUTUBE_REPLY_VIA_CONNECTOR_ONLY (CT D3 (i): a deliberate fail-closed change to a dead path).
 *   R9  YOUTUBE_NATIVE_READ_UNITS is derived from the ledger's youtubeUnitsFor (G F5 TODO on 885616f17).
 *   R10 no company on a native read => a typed refusal before ANY request, also when a read seam is injected.
 *   D1  one id space: the community action's organization_id is the social_accounts.company_id the token resolver
 *       matches (text pin), and the NULL-company legacy fallback is DOCUMENTED (PL-255).
 *
 * MOCKED: the shared Redis client is a recording stub (every eval admitted); global fetch is stubbed. No network.
 */
import * as fs from 'fs';
import * as path from 'path';

const mockEvals: Array<{ keys: string[]; order: number }> = [];
let mockEvalImpl: (() => Promise<unknown>) | null = null;
let mockOrder = 0;
jest.mock('../../queue/bullmqClient', () => ({
  getSharedRedisClient: () => ({
    eval: (_script: string, nkeys: number, ...rest: string[]) => {
      mockEvals.push({ keys: rest.slice(0, nkeys), order: ++mockOrder });
      return mockEvalImpl ? mockEvalImpl() : Promise.resolve(1);
    },
    set: async () => 'OK',
  }),
}));

import {
  listYouTubeRecentUploads,
  listYouTubeVideoComments,
  listYouTubeChannelComments,
  fetchYouTubeCommentReplies,
  YOUTUBE_NATIVE_READ_UNITS,
  youtubeAdapter,
  type YouTubeRead,
} from '../../services/platformAdapters/youtubeAdapter';
import { youtubeNativeSource } from '../../services/engagement/nativeSources/youtube';
import { executeAction } from '../../services/platformConnectors/youtubeConnector';
import type { NativeAccount } from '../../services/engagement/nativeSources/types';
import { youtubeUnitsFor } from '../../services/youtube/youtubeQuotaLedger';
import { filesMatching, isTestPath } from '../helpers/sourcePopulation';

const ROOT = path.join(__dirname, '../../..');
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const ADAPTER = 'backend/services/platformAdapters/youtubeAdapter.ts';

const ACCT: NativeAccount = { id: 'acct-1', company_id: 'co-1', platform: 'youtube', platform_user_id: 'UC_own', linked_page_id: null, granted_scopes: null };
const POST = { platformPostId: 'vid-1', createdAt: '2026-12-01T00:00:00.000Z', permalink: null };
const SINCE = '2026-12-01T00:00:00.000Z';

const realFetch = global.fetch;
let fetchCalls: Array<{ url: string; order: number }> = [];
function stubFetch(status = 200, body: unknown = { items: [] }) {
  (global as any).fetch = jest.fn(async (u: string) => {
    fetchCalls.push({ url: String(u), order: ++mockOrder });
    const text = JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
  });
}
beforeEach(() => { mockEvals.length = 0; mockEvalImpl = null; fetchCalls = []; stubFetch(); });
afterEach(() => { (global as any).fetch = realFetch; jest.restoreAllMocks(); });

const readKeys = () => mockEvals.map((e) => e.keys.find((k) => /:read:/.test(k)) ?? null);

describe('R7 the DEFAULT native read seam is metered under the account company, before each request', () => {
  it.each([
    ['uploads (channels + playlistItems)', () => listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 1 }), 1],
    ['comment threads of one video', () => listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1 }), 1],
    ['comment threads channel-wide', () => listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1 }), 1],
    ['replies via the source (listReplies)', () => youtubeNativeSource.listReplies!(ACCT, 'tok', { platformCommentId: 'c1', platformPostId: 'vid-1' } as any, { since: SINCE, pageCap: 1 } as any), 1],
  ])('CRITICAL %s: one ledger debit per request, keyed read:co-1, each BEFORE its fetch', async (_l, run, minReads) => {
    await run().catch(() => undefined);
    expect(fetchCalls.length).toBeGreaterThanOrEqual(minReads); // scenario exists: the default seam made requests
    expect(mockEvals).toHaveLength(fetchCalls.length);
    expect(readKeys().every((k) => k !== null && k.endsWith(':read:co-1'))).toBe(true);
    for (let i = 0; i < fetchCalls.length; i++) expect(mockEvals[i].order).toBeLessThan(fetchCalls[i].order);
  });

  it('CRITICAL a ledger refusal stops the read: no request is made', async () => {
    mockEvalImpl = async () => 0; // over a limit
    const err = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1 }).catch((e) => e);
    expect(mockEvals).toHaveLength(1);
    expect((err as { name?: string }).name).toBe('YouTubeQuotaRefusedError');
    expect(fetchCalls).toHaveLength(0);
  });

  it('an INJECTED read seam is used as given (no ledger call)', async () => {
    const read: YouTubeRead = jest.fn(async () => ({ items: [] }));
    await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read });
    expect(read).toHaveBeenCalledTimes(1);
    expect(mockEvals).toHaveLength(0);
  });

  it('fetchYouTubeCommentReplies takes a REQUIRED companyId first: (companyId, token, options)', () => {
    expect(fetchYouTubeCommentReplies.length).toBe(3);
    expect(src(ADAPTER)).toMatch(/export async function fetchYouTubeCommentReplies\(\s*companyId: string,\s*token: string,/);
  });

  it('every production caller of fetchYouTubeCommentReplies passes the account company', () => {
    expect(src('backend/services/engagement/nativeSources/youtube.ts')).toMatch(/fetchYouTubeCommentReplies\(acct\.company_id, token,/);
  });

  it('the unmetered default is gone: no read falls back to defaultYouTubeRead', () => {
    expect(src(ADAPTER)).not.toMatch(/o\.read \?\? defaultYouTubeRead/);
  });
});

describe('R10 no company on a native read => a typed refusal before ANY request (also with an injected seam)', () => {
  const runs: Array<[string, (a: NativeAccount, read?: YouTubeRead) => Promise<unknown>]> = [
    ['uploads', (a, read) => listYouTubeRecentUploads(a, 'tok', { since: SINCE, pageCap: 1, read })],
    ['video threads', (a, read) => listYouTubeVideoComments(a, 'tok', POST, { since: SINCE, pageCap: 1, read })],
    ['channel threads', (a, read) => listYouTubeChannelComments(a, 'tok', { since: SINCE, pageCap: 1, read })],
    ['replies', (a, read) => (fetchYouTubeCommentReplies as any)(a.company_id, 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 1, read })],
  ];
  for (const [label, run] of runs) {
    it.each([null, undefined, '', '  '])(`CRITICAL ${label}: company_id %p => YT_METER_NO_TENANT, zero reads, zero ledger calls`, async (bad) => {
      const read: YouTubeRead = jest.fn(async () => ({ items: [] }));
      await run(ACCT, read).catch(() => undefined); // scenario exists: WITH a company the same call reads
      expect(read).toHaveBeenCalled();
      (read as jest.Mock).mockClear(); fetchCalls = []; mockEvals.length = 0;
      const err = await run({ ...ACCT, company_id: bad as any }, read).catch((e) => e);
      expect((err as { code?: string })?.code).toBe('YT_METER_NO_TENANT');
      expect(read).not.toHaveBeenCalled();
      const err2 = await run({ ...ACCT, company_id: bad as any }).catch((e) => e); // default seam too
      expect((err2 as { code?: string })?.code).toBe('YT_METER_NO_TENANT');
      expect(fetchCalls).toHaveLength(0);
      expect(mockEvals).toHaveLength(0);
    });
  }
});

describe('R8 youtubeConnector reply: metered BEFORE the send under organization_id', () => {
  const action = (over: Record<string, unknown> = {}) =>
    ({ action_type: 'reply', target_id: 'UgxTOP', suggested_text: 'Thanks!', tenant_id: 'org-1', organization_id: 'org-1', ...over }) as any;
  const writeKey = () => mockEvals.map((e) => e.keys.find((k) => /:write:/.test(k)) ?? null);

  it('CRITICAL one debit keyed write:org-1, BEFORE the request; the result is the provider result', async () => {
    stubFetch(200, { id: 'UgxTOP.new1' });
    const r = await executeAction(action(), 'tok');
    expect(fetchCalls).toHaveLength(1);
    expect(mockEvals).toHaveLength(1);
    expect(writeKey()[0]).toMatch(/:write:org-1$/);
    expect(mockEvals[0].order).toBeLessThan(fetchCalls[0].order);
    expect(r).toMatchObject({ success: true, platform_id: 'UgxTOP.new1' });
  });

  it('CRITICAL metered before the send, so a FAILED send still counts (over-counts: the safe direction)', async () => {
    stubFetch(400, { error: { code: 400, message: 'bad' } });
    await executeAction(action(), 'tok');
    expect(fetchCalls).toHaveLength(1);
    expect(mockEvals).toHaveLength(1);
  });

  it.each([
    ['the ledger throws', async () => { throw new Error('ECONNREFUSED'); }],
    ['the ledger answers garbage', async () => 'nonsense'],
  ])('CRITICAL (C2) %s => the send happens and its result is byte-equal to a metered send', async (_l, impl) => {
    const errLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    stubFetch(200, { id: 'UgxTOP.new1' });
    const ok = await executeAction(action(), 'tok');
    mockEvalImpl = impl as () => Promise<unknown>; fetchCalls = []; mockEvals.length = 0;
    const r = await executeAction(action(), 'tok');
    expect(mockEvals).toHaveLength(1); // scenario exists: the meter ran and failed
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.stringify(r)).toBe(JSON.stringify(ok));
    errLog.mockRestore();
  });

  it.each([null, undefined, '', '  '])('CRITICAL (D2) organization_id %p => refused BEFORE any request: YOUTUBE_METER_NO_TENANT, zero requests, error log', async (bad) => {
    const errLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    stubFetch(200, { id: 'x' });
    await executeAction(action(), 'tok'); // scenario exists: with a tenant the same action sends
    expect(fetchCalls).toHaveLength(1);
    fetchCalls = []; mockEvals.length = 0;
    const r = await executeAction(action({ organization_id: bad }), 'tok');
    expect(r).toMatchObject({ success: false, error: 'YOUTUBE_METER_NO_TENANT' });
    expect(fetchCalls).toHaveLength(0);
    expect(mockEvals).toHaveLength(0);
    expect(errLog.mock.calls.some((c) => c.some((a) => String(a).includes('YT_METER_NO_TENANT')))).toBe(true);
    errLog.mockRestore();
  });

  it('CONTROL an unsupported action type is refused before the meter (no debit)', async () => {
    const r = await executeAction(action({ action_type: 'like' }), 'tok');
    expect(r).toMatchObject({ success: false });
    expect(mockEvals).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });
});

describe('R8b the legacy youtubeAdapter.replyToComment (no production caller) refuses before any request', () => {
  it('CRITICAL YOUTUBE_REPLY_VIA_CONNECTOR_ONLY, zero requests, zero ledger calls', async () => {
    const r = await youtubeAdapter.replyToComment('UgxTOP', 'hi', { access_token: 'tok' } as any);
    expect(r).toEqual({ success: false, error: 'YOUTUBE_REPLY_VIA_CONNECTOR_ONLY' });
    expect(fetchCalls).toHaveLength(0);
    expect(mockEvals).toHaveLength(0);
  });

  it('REPO SCAN: no production code calls .replyToComment( (only the interface and per-platform implementations)', () => {
    // The shared population scanner (git grep; never a Node tree walk - see its header).
    const CALL = '\\.replyToComment[[:space:]]*\\(';
    const all = filesMatching(CALL, { includeTests: true }); // ONE full-repo git grep
    // CONTROL: the same pattern DOES find a real call - this test file's own R8b call - once tests are included.
    expect(all).toContain('backend/tests/unit/youtubeNativeMeterSeam.test.ts');
    expect(all.filter((rel) => !isTestPath(rel))).toEqual([]);
  });
});

describe('R9 YOUTUBE_NATIVE_READ_UNITS is derived from the ledger, not a second table', () => {
  it('every entry equals youtubeUnitsFor for its v3 resource (1 each)', () => {
    for (const [r, u] of Object.entries(YOUTUBE_NATIVE_READ_UNITS)) {
      expect(u).toBe(youtubeUnitsFor(`https://www.googleapis.com/youtube/v3/${r}`));
      expect(u).toBe(1);
    }
    expect(Object.keys(YOUTUBE_NATIVE_READ_UNITS).sort()).toEqual(['channels', 'commentThreads', 'comments', 'playlistItems']);
  });
  it('the source computes it with the ledger price helper youtubeReadUnitsFor (no hand-written unit literals)', () => {
    // CT 12-11 option (b): youtubeReadUnitsFor prices from the SAME table as youtubeUnitsFor (YT-01 7d1c0f27f pins that
    // equality); the test above pins the values against youtubeUnitsFor directly.
    const s = src(ADAPTER);
    expect(s).not.toMatch(/YOUTUBE_NATIVE_READ_UNITS = \{ channels: 1/);
    expect(s).toMatch(/YOUTUBE_NATIVE_READ_UNITS[^;]*youtubeReadUnitsFor\(/s);
  });
});

describe('D1 one company id space (CT 2026-12-11)', () => {
  const resolver = () => {
    const s = src('backend/services/platformTokenService.ts');
    const at = s.indexOf('async function resolveSocialAccountIdForOrg(');
    expect(at).toBeGreaterThan(-1); // scenario exists
    return s.slice(at, s.indexOf('\n}\n', at));
  };
  it('the token resolver matches members and accounts by company_id = the action organization_id', () => {
    const r = resolver();
    expect(r).toMatch(/\.eq\('company_id', organizationId\)/);
    expect(r).toMatch(/company_id\.eq\.\$\{organizationId\}/);
  });
  it('the connector meters under organization_id, the same value as the resolved account company_id', () => {
    // G N1: companyId is the checked organization_id (requireYouTubeMeterCompany returns its input), and only it is metered.
    const s = src('backend/services/platformConnectors/youtubeConnector.ts');
    expect(s).toMatch(/companyId = requireYouTubeMeterCompany\(action\.organization_id, /);
    expect(s.match(/meterYouTubeReplyWrite\(/g)).toHaveLength(1);
    expect(s).toMatch(/meterYouTubeReplyWrite\(\{ companyId \}\)/);
  });
  it('DOCUMENTED (PL-255, flip deliberately when fixed): a NULL-company account of an org member is still used to send for that org', () => {
    expect(resolver()).toMatch(/company_id\.is\.null/);
  });
});

// ── G on 5271b3d73 (F3): a meter refusal for a missing tenant and an unpriceable resource are TYPED errors of OUR code,
// not a lost provider answer: the native read passes them through unchanged (never 'no_response'), and the source
// contract maps YT_METER_NO_TENANT to the run's stopped value 'tenant'.
import { YouTubeMeterNoTenantError } from '../../services/youtube/youtubeNativeMeter';
import { NATIVE_SOURCE_REFUSAL_CODE_TO_STOPPED } from '../../services/engagement/nativeSources/types';

describe('G F3 typed meter errors pass through the native read unchanged', () => {
  const runs: Array<[string, (read: YouTubeRead) => Promise<unknown>]> = [
    ['uploads', (read) => listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 1, read })],
    ['video threads', (read) => listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read })],
    ['channel threads', (read) => listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read })],
    ['replies', (read) => fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 1, read })],
  ];
  for (const [label, run] of runs) {
    it(`CRITICAL ${label}: a YouTubeMeterNoTenantError from the seam is rethrown as the SAME error (code YT_METER_NO_TENANT)`, async () => {
      const thrown = new YouTubeMeterNoTenantError('test seam');
      const err = await run(jest.fn(async () => { throw thrown; })).catch((e) => e);
      expect(err).toBe(thrown);
    });
    it(`CRITICAL ${label}: YOUTUBE_READ_RESOURCE_UNKNOWN from the seam is rethrown as the SAME error`, async () => {
      const thrown = new Error('YOUTUBE_READ_RESOURCE_UNKNOWN: search is not a native read resource');
      const err = await run(jest.fn(async () => { throw thrown; })).catch((e) => e);
      expect(err).toBe(thrown);
    });
    it(`CONTROL ${label}: any other error is still a provider failure, status 0, no_response`, async () => {
      const err = await run(jest.fn(async () => { throw new TypeError('fetch failed'); })).catch((e) => e);
      expect(err).toEqual(expect.objectContaining({ kind: 'provider', status: 0, providerCode: 'no_response' }));
    });
  }
  it('the source error contract maps YT_METER_NO_TENANT to stopped = tenant', () => {
    expect(NATIVE_SOURCE_REFUSAL_CODE_TO_STOPPED).toEqual({ YT_METER_NO_TENANT: 'tenant' });
    expect(new YouTubeMeterNoTenantError('x').code).toBe('YT_METER_NO_TENANT');
  });
});

// ── G on 5271b3d73 (N1): the connector refuses a missing tenant with the meter's OWN predicate, so the two can never
// diverge (a divergence would let the meter throw inside the send path and surface as outcome_unknown).
describe('G N1 the connector uses requireYouTubeMeterCompany, not a second predicate', () => {
  const CONNECTOR = 'backend/services/platformConnectors/youtubeConnector.ts';
  it('the connector calls requireYouTubeMeterCompany and has no hand-written blank check on organization_id', () => {
    const s = src(CONNECTOR);
    expect(s).toMatch(/requireYouTubeMeterCompany\(action\.organization_id,/);
    expect(s).not.toMatch(/organizationId\.trim\(\) === ''/);
    expect(s).toMatch(/meterYouTubeReplyWrite\(\{ companyId \}\)/);
  });
});

// ── G on 5271b3d73 (N4): an injected read seam is for tests only. No production file passes `read:` into a native
// YouTube read, which would bypass the meter. Each call's argument list is scanned (balanced parentheses).
const NATIVE_READ_FNS = /\b(listYouTubeRecentUploads|listYouTubeVideoComments|listYouTubeChannelComments|fetchYouTubeCommentReplies)\s*\(/g;
function injectedReadCalls(file: string, text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(NATIVE_READ_FNS)) {
    const at = m.index!;
    if (/function\s+$/.test(text.slice(Math.max(0, at - 20), at))) continue; // the declaration itself
    let depth = 0; let end = at + m[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    if (/\bread\s*[:,}]/.test(text.slice(at + m[0].length, end))) hits.push(`${file}: ${m[1]}`);
  }
  return hits;
}
describe('G N4 no production code injects a read seam into a native YouTube read', () => {
  it('REPO SCAN: zero production calls of listYouTube* / fetchYouTubeCommentReplies pass read', () => {
    const files = filesMatching('(listYouTube(RecentUploads|VideoComments|ChannelComments)|fetchYouTubeCommentReplies)', { includeTests: true });
    expect(files).toContain('backend/services/engagement/nativeSources/youtube.ts'); // CONTROL: the real callers are scanned
    expect(files).toContain('backend/tests/unit/youtubeNativeMeterSeam.test.ts'); // and this file's own injected calls
    expect(injectedReadCalls('seam', src('backend/tests/unit/youtubeNativeMeterSeam.test.ts')).length).toBeGreaterThan(0);
    const prod = files.filter((rel) => !isTestPath(rel));
    expect(prod.flatMap((rel) => injectedReadCalls(rel, src(rel)))).toEqual([]);
  });
  it('RED CONTROL: a planted production call with read: is found (also as shorthand)', () => {
    expect(injectedReadCalls('x.ts', 'await listYouTubeVideoComments(acct, token, post, { since, read: myRead });')).toHaveLength(1);
    expect(injectedReadCalls('x.ts', 'await fetchYouTubeCommentReplies(co, t, {\n  parentId,\n  read,\n});')).toHaveLength(1);
    expect(injectedReadCalls('x.ts', 'export async function listYouTubeVideoComments(acct, token, post, o: { read?: YouTubeRead }) {}')).toHaveLength(0);
  });
});
