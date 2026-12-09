/**
 * WP-YT-LEDGER design v2.4 §5 S1 — STATIC NO-BYPASS TEST (G on 302ba0790, required item 1).
 *
 * Scope: executable TypeScript under backend/**, pages/api/**, lib/** (not backend/tests/**, not *.d.ts). Every
 * string / template literal containing `youtube/v3` OUTSIDE the ledger module must be named below:
 *   - ALLOWLIST: a non-call occurrence (preset / registry metadata, an error string), with why; or
 *   - PENDING_MIGRATION: a call site that still reaches the YouTube Data API without the ledger, with its owner and
 *     the package it moves in (design §7: the ledger + the fetchWithRetry guard + intelligence metering ship first,
 *     then each call site moves onto the ledger and its entry is deleted here).
 * Anything else fails with file:line. An entry that no longer matches EXACTLY its count fails too (no stale
 * exemptions): moving a call site onto the ledger therefore forces its entry out of this list.
 * Comments are not scanned (the TypeScript AST is walked: only string / template literal text counts).
 *
 * CALL_SITE_PINS lists every call (G's 15) that still reaches YouTube unmetered, including those whose URL comes from
 * a constant on another line; a pin whose text is gone fails (stale) so this list cannot silently outlive a migration.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const ROOT = path.join(__dirname, '../../..');
const LEDGER_MODULE = 'backend/services/youtube/youtubeQuotaLedger.ts';
const PATTERN = /youtube\/v3/;

type Owner = 'SOCIAL-3E' | 'YT-01';
type Entry = { file: string; contains: string; count: number; why: string };
type Pending = Entry & { owner: Owner; movesIn: string };

/** Non-call occurrences (design S1 allowlist). */
export const ALLOWLIST: Entry[] = [
  { file: 'backend/services/externalApiPresets.ts', contains: 'youtube/v3/search', count: 2, why: 'preset base URLs; the request is made by fetchWithRetry, which the ledger guard meters' },
  { file: 'backend/services/externalApi/singleSourceFetcher.ts', contains: 'youtube/v3/search', count: 2, why: 'preset base URL / env-key lookup for the intelligence source; the request is made by fetchWithRetry, which the ledger guard meters' },
  { file: 'backend/services/platformRegistryService.ts', contains: 'https://www.googleapis.com/youtube/v3', count: 1, why: 'platform registry metadata (api_base_url); no request is made from it' },
  { file: 'pages/api/auth/youtube/callback.ts', contains: 'no channel returned from /youtube/v3/channels', count: 1, why: 'error string (failure_detail), not a call' },
];

/** Call sites still to move onto the ledger (G's 15; design §10 ownership). */
export const PENDING_MIGRATION: Pending[] = [
  // publishing (YT-01 owns the adapter files)
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'upload/youtube/v3/videos', count: 1, why: 'resumable upload initiate (:249); the upload PUT (:273) uses the returned uploadUrl', owner: 'YT-01', movesIn: 'YouTube publishing call-site package' },
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'https://www.googleapis.com/youtube/v3/videos', count: 2, why: 'videos.update metadata (:304) and post-publish update (:448)', owner: 'YT-01', movesIn: 'YouTube publishing call-site package' },
  { file: 'backend/adapters/youtubeThumbnail.ts', contains: 'upload/youtube/v3/thumbnails/set', count: 1, why: 'thumbnails.set (:59)', owner: 'YT-01', movesIn: 'YouTube publishing call-site package' },
  { file: 'backend/services/socialPlatformPublisher.ts', contains: 'youtube/v3/videos?part=snippet,status', count: 1, why: 'legacy publisher videos.insert (:154)', owner: 'SOCIAL-3E', movesIn: 'YouTube publishing call-site package' },
  // polling / engagement (YT-01 owns the adapter + connector)
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'https://www.googleapis.com/youtube/v3', count: 1, why: 'YOUTUBE_API base for comment / channel reads (:25 :77 :108 :130)', owner: 'YT-01', movesIn: 'native-post YouTube source (design §10)' },
  { file: 'backend/services/platformConnectors/youtubeConnector.ts', contains: 'youtube/v3/comments?part=snippet', count: 1, why: 'reply insert (:13-14)', owner: 'YT-01', movesIn: 'native-post YouTube source (design §10)' },
  // analytics
  { file: 'backend/services/platformAnalyticsIngester.ts', contains: 'youtube/v3/', count: 2, why: 'videos / channels statistics (:215 :237)', owner: 'SOCIAL-3E', movesIn: 'YouTube analytics call-site package' },
  // probes / account checks / OAuth (SOCIAL-3E: token lifecycle)
  { file: 'backend/services/integrations/healthProbeService.ts', contains: 'youtube/v3/channels?part=id&mine=true', count: 1, why: 'health probe URL (used at :59)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/accounts/[platform]/test.ts', contains: 'youtube/v3/channels?part=snippet&mine=true', count: 1, why: 'account test endpoint (:83, fetched at :98)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/social-accounts/verify-config.ts', contains: 'youtube/v3/channels?part=id,snippet&mine=true', count: 1, why: 'verify-config live check (:86-87)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/auth/youtube/callback.ts', contains: 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', count: 1, why: 'OAuth callback channel read (:150)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
];

/** Every unmetered CALL (G's 15), pinned by its call text, including calls whose URL is a constant elsewhere. */
export const CALL_SITE_PINS: Array<{ file: string; contains: string; owner: Owner }> = [
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'const initiateResponse = await axios.post(', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'const uploadResponse = await axios.put(uploadUrl, buffer', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'const response = await axios.put(apiUrl, {', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'await axios.put(updateUrl, {', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeThumbnail.ts', contains: 'const resp = await axios.post(', owner: 'YT-01' },
  { file: 'backend/services/socialPlatformPublisher.ts', contains: 'youtube/v3/videos?part=snippet,status', owner: 'SOCIAL-3E' },
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'const response = await fetch(u.toString(), {', owner: 'YT-01' },
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'const res = await fetch(', owner: 'YT-01' },
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'const response = await fetch(', owner: 'YT-01' },
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: '`${YOUTUBE_API}/channels`', owner: 'YT-01' },
  { file: 'backend/services/platformConnectors/youtubeConnector.ts', contains: 'const { data } = await providerRequest(', owner: 'YT-01' },
  { file: 'backend/services/platformAnalyticsIngester.ts', contains: 'youtube/v3/videos?part=statistics', owner: 'SOCIAL-3E' },
  { file: 'backend/services/platformAnalyticsIngester.ts', contains: 'youtube/v3/channels?part=statistics', owner: 'SOCIAL-3E' },
  { file: 'backend/services/integrations/healthProbeService.ts', contains: 'const res = await fetch(url, { headers });', owner: 'SOCIAL-3E' },
  { file: 'pages/api/accounts/[platform]/test.ts', contains: 'const response = await safeFetch(endpoint, {', owner: 'SOCIAL-3E' },
  { file: 'pages/api/social-accounts/verify-config.ts', contains: 'youtube/v3/channels?part=id,snippet&mine=true', owner: 'SOCIAL-3E' },
  { file: 'pages/api/auth/youtube/callback.ts', contains: "const channelResponse = await fetch('https://www.googleapis.com/youtube/v3/channels", owner: 'SOCIAL-3E' },
];

export type Occurrence = { file: string; line: number; text: string };

/** Every string / template literal containing youtube/v3 in one file (comments never count). */
export function literalOccurrences(file: string, source: string): Occurrence[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Occurrence[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      const text = (n as ts.LiteralLikeNode).text;
      if (PATTERN.test(text)) out.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || r === 'backend/tests') continue;
        walk(r);
      } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        out.push(r);
      }
    }
  };
  for (const d of ['backend', 'pages/api', 'lib']) walk(d);
  return out;
}

/** The check, pure: returns the problems (empty = pass). */
export function noBypassProblems(occurrences: Occurrence[], entries: Entry[]): string[] {
  const problems: string[] = [];
  const hits = new Map<Entry, number>();
  for (const o of occurrences) {
    if (o.file === LEDGER_MODULE) continue;
    const entry = entries.find((e) => e.file === o.file && o.text.includes(e.contains));
    if (!entry) { problems.push(`UNMETERED youtube/v3 at ${o.file}:${o.line} ("${o.text.slice(0, 80)}")`); continue; }
    hits.set(entry, (hits.get(entry) ?? 0) + 1);
  }
  for (const e of entries) {
    const n = hits.get(e) ?? 0;
    if (n !== e.count) problems.push(`STALE entry ${e.file} "${e.contains}": expected ${e.count} occurrence(s), found ${n}`);
  }
  return problems;
}

const ALL_ENTRIES: Entry[] = [...ALLOWLIST, ...PENDING_MIGRATION];
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('WP-YT-LEDGER S1: no YouTube Data API call outside the ledger (static)', () => {
  it('every youtube/v3 literal in backend/**, pages/api/**, lib/** is the ledger, allow-listed, or a named pending migration', () => {
    const occurrences = sourceFiles().flatMap((f) => literalOccurrences(f, read(f)));
    expect(noBypassProblems(occurrences, ALL_ENTRIES)).toEqual([]);
  });

  it('every pending call-site pin still exists (a migrated call must leave this list)', () => {
    const stale = CALL_SITE_PINS.filter((p) => !read(p.file).includes(p.contains)).map((p) => `${p.file}: "${p.contains}"`);
    expect(stale).toEqual([]);
    expect(CALL_SITE_PINS).toHaveLength(17); // G's 15 call sites; :13-14 and :86-87 are one call each, the upload is initiate + PUT
  });

  it('every pending entry names an owner and the package it moves in', () => {
    for (const p of PENDING_MIGRATION) {
      expect(['SOCIAL-3E', 'YT-01']).toContain(p.owner);
      expect(p.movesIn.length).toBeGreaterThan(0);
    }
  });

  // ── red controls: the checker itself ──
  it('RED CONTROL: a NEW call planted in an executable file fails with file:line', () => {
    const planted = literalOccurrences('backend/services/someNewService.ts', "await fetch('https://www.googleapis.com/youtube/v3/search?q=x');\n");
    expect(noBypassProblems(planted, ALL_ENTRIES).some((p) => p.startsWith('UNMETERED youtube/v3 at backend/services/someNewService.ts:1'))).toBe(true);
  });
  it('RED CONTROL: a SECOND unlisted call in an allow-listed file fails (counts are exact)', () => {
    const real = literalOccurrences('backend/services/platformRegistryService.ts', read('backend/services/platformRegistryService.ts'));
    const extra = literalOccurrences('backend/services/platformRegistryService.ts', "fetch('https://www.googleapis.com/youtube/v3/videos');\n");
    const problems = noBypassProblems([...real, ...extra], [ALLOWLIST.find((e) => e.file === 'backend/services/platformRegistryService.ts')!]);
    expect(problems.some((p) => p.startsWith('STALE entry backend/services/platformRegistryService.ts'))).toBe(true);
  });
  it('RED CONTROL: an entry whose occurrence is gone (migrated) fails as STALE', () => {
    expect(noBypassProblems([], [ALLOWLIST[0]])).toEqual([`STALE entry ${ALLOWLIST[0].file} "${ALLOWLIST[0].contains}": expected 2 occurrence(s), found 0`]);
  });
  it('CONTROL: comments are not occurrences; the ledger module is exempt', () => {
    expect(literalOccurrences('x.ts', '// https://www.googleapis.com/youtube/v3/videos\n/* youtube/v3 */\n')).toEqual([]);
    expect(noBypassProblems([{ file: LEDGER_MODULE, line: 1, text: 'https://www.googleapis.com/youtube/v3/x' }], [])).toEqual([]);
  });
});
