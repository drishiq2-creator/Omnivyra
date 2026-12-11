/**
 * Native-post engagement: the source contract (design v2.5 §6; nativeSources/types.ts + index.ts, SOCIAL-3E).
 * Pins, from the first commit on, what every platform source file may and may not do, so a source built by a peer
 * (YouTube YT-01, Threads TH-01, Facebook SPARE-86, Instagram TH-01) cannot become a second ingestion path:
 *   - nothing is registered until its owner's registration line lands after G;
 *   - no file under nativeSources/ imports the database, the token store, the evaluation / auto-execute service, the
 *     writer, or builds a YouTube API URL;
 *   - the skip rule can reuse THE tenant rule (resolveIngestTenant is exported, not copied).
 * The shapes themselves are checked by tsc (a conforming fixture source below must compile).
 */
import * as fs from 'fs';
import * as path from 'path';
import { nativeSourceFor, registeredNativePlatforms } from '../../services/engagement/nativeSources';
import type { NativeEngagementSource, NativeAccount, NativePlatform, RawComment } from '../../services/engagement/nativeSources/types';
import {
  NATIVE_BACKOFF_KEY, NATIVE_BACKOFF_RATE_START_SECONDS, NATIVE_BACKOFF_RATE_MAX_SECONDS,
  NATIVE_SOURCE_ERROR_TABLE, YOUTUBE_QUOTA_REASON_TO_STOPPED,
} from '../../services/engagement/nativeSources/types';
import { assertNormaliseConformance, assertListingShape } from '../helpers/nativeSourceConformance';
import { youtubeNativeSource } from '../../services/engagement/nativeSources/youtube';

const REPO = path.resolve(__dirname, '../../..');
const DIR = path.join(REPO, 'backend/services/engagement/nativeSources');

// Executable source with comments removed (a rule explained in prose is not a violation). A line comment is `//` at the
// start of a line or after whitespace only (G F7): `https://...` and a template join like `${base}//youtube/v3` stay code.
const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
const code = (file: string) => strip(fs.readFileSync(file, 'utf8'));

const FORBIDDEN: Array<[string, RegExp]> = [
  ['database client', /db\/supabaseClient|db\/writeOwner|ownedDbTable|ownedDbRpc|supabase\.from|\.rpc\(/],
  ['token store', /auth\/tokenStore|getToken\(|tokenRefresh/],
  ['auto-rules / evaluation', /engagementEvaluationService|autoExecute|evaluatePostEngagement/],
  ['the writer', /engagementNormalizationService|insertMessage|mergeMessage|resolveThread/],
  ['lead signals', /leadDetectionService|processMessageForLeads|writeLeadSignal/],
  ['a raw YouTube API URL', /youtube\/v3/],
  ['an env switch', /process\.env/],
];

describe('native source contract: the registry', () => {
  it('only sources that passed G are registered: youtube (5b G YES, 5b-pre meter G YES 2026-12-11)', () => {
    expect(registeredNativePlatforms()).toEqual(['youtube']);
    expect(nativeSourceFor('youtube')).toBe(youtubeNativeSource);
    // 'threads' is a NativePlatform (not in CANONICAL_PLATFORMS): typed without a cast since 2026-12-10. X is
    // 'twitter' in CANONICAL_PLATFORMS ('x' is not a NativePlatform: TS2322, found by YT-01 12-10).
    const unregistered: NativePlatform[] = ['facebook', 'instagram', 'threads', 'twitter', 'linkedin'];
    for (const p of unregistered) {
      expect(nativeSourceFor(p)).toBeNull();
    }
  });
});

describe('native source contract: what a file under nativeSources/ may not touch', () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.ts')).map((f) => path.join(DIR, f));

  it('scenario exists: the directory holds the contract and the registry', () => {
    expect(files.map((f) => path.basename(f)).sort()).toEqual(expect.arrayContaining(['index.ts', 'types.ts']));
  });

  for (const [what, re] of FORBIDDEN) {
    it(`no file imports or calls ${what}`, () => {
      const hits = files.filter((f) => re.test(code(f))).map((f) => path.relative(REPO, f));
      expect(hits).toEqual([]);
    });
  }

  it('CONTROL: the scan bites (a source that reads the DB and builds a YouTube URL is caught)', () => {
    const bad = "import { ownedDbTable } from '../../../db/writeOwner';\nconst u = 'https://www.googleapis.com/youtube/v3/comments';";
    const caught = FORBIDDEN.filter(([, re]) => re.test(bad)).map(([w]) => w);
    expect(caught).toEqual(['database client', 'a raw YouTube API URL']);
  });

  it('CONTROL (G F7): a URL joined in a template (`${base}//youtube/v3`) is still caught after comment stripping', () => {
    const tpl = 'const u = `${base}//youtube/v3/commentThreads`; // a trailing comment';
    expect(FORBIDDEN.filter(([, re]) => re.test(strip(tpl))).map(([w]) => w)).toEqual(['a raw YouTube API URL']);
    expect(strip('x(); // youtube/v3 in prose only')).not.toMatch(/youtube\/v3/);
  });

  it('CONTROL: a forbidden word inside a comment is not a violation', () => {
    expect(FORBIDDEN.some(([, re]) => re.test(code(path.join(DIR, 'types.ts'))))).toBe(false);
    expect(fs.readFileSync(path.join(DIR, 'types.ts'), 'utf8')).toMatch(/youtube\/v3/); // the prose names it
  });
});

describe('native source contract: the shapes compile and the skip rule can reuse the tenant rule', () => {
  it('a conforming fixture source type-checks and normalise is pure over its input', () => {
    const acct: NativeAccount = { id: 'a', company_id: 'c', platform: 'facebook', platform_user_id: 'u', linked_page_id: 'p', granted_scopes: null };
    const fixture: NativeEngagementSource = {
      platform: 'facebook',
      listRecentPosts: async () => ({ posts: [], exhausted: true }),
      listComments: async (_a, _t, _p, o) => ({ rows: [], exhausted: true, nextPageToken: o.pageToken ?? null }),
      normalise: (_a, raw: RawComment) => ({
        platform_message_id: raw.platformCommentId, platform_parent_id: raw.parentPlatformId, message_type: 'comment',
        direction: raw.authorPlatformId === acct.linked_page_id ? 'outgoing' : 'incoming', content: '',
        platform_created_at: raw.createdAt, author: { platform_user_id: raw.authorPlatformId, username: null, display_name: null, profile_url: null },
        like_count: null, reply_count: null, raw_payload: {},
      }),
    };
    const raw: RawComment = { platformCommentId: 'c1', platformPostId: 'p1', parentPlatformId: null, createdAt: null, authorPlatformId: 'p', resource: {} };
    expect(fixture.normalise(acct, raw)?.direction).toBe('outgoing');
    expect(fixture.normalise(acct, { ...raw, authorPlatformId: 'someone' })?.direction).toBe('incoming');
    // G F6: the shared conformance helper passes on a conforming source ...
    assertNormaliseConformance(fixture, { acct, own: raw, other: { ...raw, authorPlatformId: 'someone' }, unknownCounts: raw });
  });

  it('CONTROL (G F6): the conformance helper rejects an impure normaliser, an invented 0 count and a non-Z time', async () => {
    const acct: NativeAccount = { id: 'a', company_id: 'c', platform: 'facebook', platform_user_id: 'u', linked_page_id: 'p', granted_scopes: null };
    const raw: RawComment = { platformCommentId: 'c1', platformPostId: 'p1', parentPlatformId: null, createdAt: null, authorPlatformId: 'p', resource: {} };
    const row = (r: RawComment) => ({
      platform_message_id: r.platformCommentId, platform_parent_id: null, message_type: 'comment' as const,
      direction: (r.authorPlatformId === 'p' ? 'outgoing' : 'incoming') as 'outgoing' | 'incoming', content: '', platform_created_at: null,
      author: { platform_user_id: null, username: null, display_name: null, profile_url: null }, like_count: null, reply_count: null, raw_payload: {},
    });
    const fx = { acct, own: raw, other: { ...raw, authorPlatformId: 'x' }, unknownCounts: raw };
    let n = 0;
    expect(() => assertNormaliseConformance({ normalise: (_a, r) => ({ ...row(r), content: String(n++) }) }, fx)).toThrow();
    expect(() => assertNormaliseConformance({ normalise: (_a, r) => { (global as any).fetch('x'); return row(r); } }, fx)).toThrow();
    expect(() => assertNormaliseConformance({ normalise: (_a, r) => ({ ...row(r), like_count: 0 }) }, fx)).toThrow();
    expect(() => assertNormaliseConformance({ normalise: (_a, r) => ({ ...row(r), platform_created_at: '2026-12-10T08:00:00+0000' }) }, fx)).toThrow();
    expect(() => assertListingShape({ rows: [], exhausted: 'yes' })).toThrow();
    expect(() => assertListingShape({ rows: [{ ...raw, createdAt: '2026-12-10T08:00:00+0000' }], exhausted: true })).toThrow();
    assertListingShape({ rows: [{ ...raw, createdAt: '2026-12-10T08:00:00.000Z' }], exhausted: false, nextPageToken: 'tok' });
  });

  it('G F1/F2: every YouTube quota reason maps to a stop; 403 rate codes are rate_limited, not auth', () => {
    expect(YOUTUBE_QUOTA_REASON_TO_STOPPED).toEqual({ quota: 'quota', quota_exhausted: 'quota', quota_unknown: 'quota_unknown' });
    const byKind = (k: string) => NATIVE_SOURCE_ERROR_TABLE.filter((r) => r.kind === k).map((r) => r.when).join(' | ');
    expect(byKind('rate_limited')).toMatch(/rateLimitExceeded/);
    expect(byKind('rate_limited')).toMatch(/613/);
    expect(byKind('rate_limited')).toMatch(/429/);
    expect(byKind('provider')).toMatch(/no answer/);
    // YT-01 / G 12-09: one video with comments disabled skips that video; it never parks the channel until reconnect.
    const disabled = NATIVE_SOURCE_ERROR_TABLE.find((r) => /commentsDisabled/.test(r.when))!;
    expect([disabled.kind, disabled.stopped]).toEqual(['provider', 'skip_post']);
    expect(byKind('auth')).toMatch(/insufficientPermissions/);
    expect(byKind('auth')).not.toMatch(/commentsDisabled/);
    // Meta returns OAuthException auth codes on 400 as well as 403: the auth row is decided by the code, not the status.
    const metaAuth = NATIVE_SOURCE_ERROR_TABLE.find((r) => /OAuthException/.test(r.when))!;
    expect(metaAuth.kind).toBe('auth');
    expect(metaAuth.when).toMatch(/whatever the HTTP status \(400 or 403\)/);
    expect(NATIVE_SOURCE_ERROR_TABLE.some((r) => r.stopped === 'skip_post')).toBe(true);
  });

  it('backoff constants match the design (15 min start, 4 h cap) and the key is per account', () => {
    expect([NATIVE_BACKOFF_RATE_START_SECONDS, NATIVE_BACKOFF_RATE_MAX_SECONDS]).toEqual([900, 14400]);
    expect(NATIVE_BACKOFF_KEY('acc-1')).toBe('native:backoff:acc-1');
  });

  it('resolveIngestTenant and its result type are exported for the skip rule (one rule, no copy)', () => {
    const src = fs.readFileSync(path.join(REPO, 'backend/services/engagementIngestionService.ts'), 'utf8');
    expect(src).toMatch(/^export async function resolveIngestTenant\(/m);
    expect(src).toMatch(/^export type IngestTenantResolution =/m);
    expect(src).toMatch(/^export const INGEST_WINDOW_DAYS = 30;/m);
  });
});
