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
import type { NativeEngagementSource, NativeAccount, RawComment } from '../../services/engagement/nativeSources/types';
import { NATIVE_BACKOFF_KEY, NATIVE_BACKOFF_RATE_START_SECONDS, NATIVE_BACKOFF_RATE_MAX_SECONDS } from '../../services/engagement/nativeSources/types';

const REPO = path.resolve(__dirname, '../../..');
const DIR = path.join(REPO, 'backend/services/engagement/nativeSources');

// Executable source of a file with line and block comments removed (a rule explained in prose is not a violation).
const code = (file: string) => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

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
  it('nothing is registered before its owner\'s source passes G', () => {
    expect(registeredNativePlatforms()).toEqual([]);
    for (const p of ['facebook', 'instagram', 'youtube', 'threads', 'x', 'linkedin'] as const) {
      expect(nativeSourceFor(p as any)).toBeNull();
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
