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
 *
 * WHAT A LITERAL SCAN CANNOT SEE (G on 991a56f19 N-a; documented limits, partly closed below):
 *   - a URL assembled at runtime from pieces (host / 'youtube' / 'v3' in separate literals, or from env / DB values):
 *     the SPLIT scan below flags literals that look like such pieces (a googleapis.com literal that names youtube
 *     outside 'youtube/v3', or a bare '/v3' path piece next to a googleapis.com literal); a URL that comes entirely
 *     from configuration (e.g. external_api_sources.base_url) is metered at runtime by the fetchWithRetry guard,
 *     not by this test;
 *   - a NEW call that reuses an existing URL constant (e.g. YOUTUBE_API): the per-file identifier count below pins
 *     how many times each such constant is used, so a new use fails until it is listed;
 *   - code outside the scanned roots / file types (scanned: backend, pages/api, lib, utils, shared, modules, features;
 *     .ts .tsx .js, not tests, not .d.ts, not node_modules).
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
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'upload/youtube/v3/videos', count: 1, why: 'resumable upload initiate (:569); the chunk PUTs (:457 :466) use the returned uploadUrl', owner: 'YT-01', movesIn: 'YouTube publishing call-site package' },
  // (YT-3, 65252bf3e on main: both videos.update calls were removed; their entry left with them.)
  { file: 'backend/adapters/youtubeThumbnail.ts', contains: 'upload/youtube/v3/thumbnails/set', count: 1, why: 'thumbnails.set (:59)', owner: 'YT-01', movesIn: 'YouTube publishing call-site package' },
  { file: 'backend/services/socialPlatformPublisher.ts', contains: 'youtube/v3/videos?part=snippet,status', count: 1, why: 'legacy publisher videos.insert (:154)', owner: 'SOCIAL-3E', movesIn: 'YouTube publishing call-site package' },
  // polling / engagement (YT-01 owns the adapter + connector)
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'https://www.googleapis.com/youtube/v3', count: 1, why: 'YOUTUBE_API base for comment / channel reads (:25 :77 :108 :130)', owner: 'YT-01', movesIn: 'native-post YouTube source (design §10)' },
  { file: 'backend/services/platformConnectors/youtubeConnector.ts', contains: 'youtube/v3/comments?part=snippet', count: 1, why: 'reply insert (comments.insert)', owner: 'YT-01', movesIn: 'metered by meterYouTubeReplyWrite (write, never refused) — 5b-pre' },
  // analytics
  { file: 'backend/services/platformAnalyticsIngester.ts', contains: 'youtube/v3/', count: 2, why: 'videos / channels statistics (:215 :237)', owner: 'SOCIAL-3E', movesIn: 'YouTube analytics call-site package' },
  // probes / account checks / OAuth (SOCIAL-3E: token lifecycle)
  { file: 'backend/services/integrations/healthProbeService.ts', contains: 'youtube/v3/channels?part=id&mine=true', count: 1, why: 'health probe URL (used at :59)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/accounts/[platform]/test.ts', contains: 'youtube/v3/channels?part=snippet&mine=true', count: 1, why: 'account test endpoint (:83, fetched at :98)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/social-accounts/verify-config.ts', contains: 'youtube/v3/channels?part=id,snippet&mine=true', count: 1, why: 'verify-config live check (:86-87)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
  { file: 'pages/api/auth/youtube/callback.ts', contains: 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', count: 1, why: 'OAuth callback channel read (:150)', owner: 'SOCIAL-3E', movesIn: 'token-lifecycle call-site package' },
];

/**
 * N-a: files that build YouTube URLs from a CONSTANT: the exact number of identifier uses of that constant (the
 * declaration excluded). A new use (a new unmetered call) or a removed one (a migration) fails until this is updated.
 */
export const URL_CONSTANT_USES: Array<{ file: string; identifier: string; uses: number; owner: Owner }> = [
  // 5b-pre: 3 -> 2. The legacy replyToComment no longer builds `${YOUTUBE_API}/comments?part=snippet` (it refuses before
  // any request, R8b). Left: youTubeGet's `${YOUTUBE_API}/${path}` (metered: reached only through meteredYouTubeRead,
  // pinned below) and the connection test's `${YOUTUBE_API}/channels`.
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', identifier: 'YOUTUBE_API', uses: 2, owner: 'YT-01' },
];

/** N-a: literals that look like PIECES of a split YouTube URL; each must be named here (none today). */
export const SPLIT_ALLOWLIST: Entry[] = [];

/** Every unmetered CALL (G's 15), pinned by its call text, including calls whose URL is a constant elsewhere. */
export const CALL_SITE_PINS: Array<{ file: string; contains: string; owner: Owner }> = [
  { file: 'backend/adapters/youtubeAdapter.ts', contains: 'const initiateResponse = await axios.post(', owner: 'YT-01' },
  // YT-1 chunked upload: the status query and the chunk send are two PUTs to the session URL (YT-3 removed the two
  // videos.update PUTs).
  { file: 'backend/adapters/youtubeAdapter.ts', contains: '? await axios.put(uploadUrl, Buffer.alloc(0), {', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeAdapter.ts', contains: ': await axios.put(uploadUrl, data.subarray(confirmed - start), {', owner: 'YT-01' },
  { file: 'backend/adapters/youtubeThumbnail.ts', contains: 'const resp = await axios.post(', owner: 'YT-01' },
  { file: 'backend/services/socialPlatformPublisher.ts', contains: 'youtube/v3/videos?part=snippet,status', owner: 'SOCIAL-3E' },
  // PL-265 removed the legacy fetchComments commentThreads pin: that read now goes through readSeamFor (metered under
  // the post account's company, METERED_SEAM below) and no longer calls youTubeGet directly.
  // 5b-pre removed two pins: the native read seam's youTubeGet call (G F2: now reached only through meteredYouTubeRead,
  // pinned by METERED_SEAM below) and the legacy replyToComment POST (it refuses before any request, R8b).
  { file: 'backend/services/platformAdapters/youtubeAdapter.ts', contains: 'const response = await fetch(u.toString(), {', owner: 'YT-01' },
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

/** N-a: literals that look like pieces of a split YouTube URL (host + youtube outside 'youtube/v3', or a bare v3 piece). */
export function splitPieceOccurrences(file: string, source: string): Occurrence[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : (file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS));
  const lits: Occurrence[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      lits.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: (n as ts.LiteralLikeNode).text });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const hasGoogleapis = lits.some((l) => /googleapis\.com/.test(l.text));
  return lits.filter((l) =>
    (/googleapis\.com/.test(l.text) && /youtube/i.test(l.text) && !PATTERN.test(l.text) && !/googleapis\.com\/auth\/youtube/.test(l.text))
    || (hasGoogleapis && /^\/?v3(\/|$)/.test(l.text)));
}

/** N-a: identifier uses of a URL constant (the declaration name itself excluded). */
export function identifierUses(file: string, source: string, identifier: string): number {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === identifier && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) n += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

/** Every string / template literal containing youtube/v3 in one file (comments never count). */
export function literalOccurrences(file: string, source: string): Occurrence[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : (file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS));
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
      } else if (/\.(tsx?|js)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        out.push(r);
      }
    }
  };
  // N-a: .js too, and the other source roots that exist in this repo.
  for (const d of ['backend', 'pages/api', 'lib', 'utils', 'shared', 'modules', 'features']) walk(d);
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

  it('N-a: no unlisted PIECE of a split YouTube URL anywhere in scope', () => {
    const pieces = sourceFiles().flatMap((f) => splitPieceOccurrences(f, read(f)));
    expect(noBypassProblems(pieces, SPLIT_ALLOWLIST)).toEqual([]);
  });

  it('N-a: each URL constant is used exactly as often as listed (a new use is a new unmetered call)', () => {
    for (const c of URL_CONSTANT_USES) expect({ file: c.file, uses: identifierUses(c.file, read(c.file), c.identifier) }).toEqual({ file: c.file, uses: c.uses });
  });

  it('every pending call-site pin still exists (a migrated call must leave this list)', () => {
    const stale = CALL_SITE_PINS.filter((p) => !read(p.file).includes(p.contains)).map((p) => `${p.file}: "${p.contains}"`);
    expect(stale).toEqual([]);
    // 17 at c49a8bc16 (G's 15 call sites; :13-14 and :86-87 are one call each, the upload was initiate + PUT).
    // YT-01 on main: -2 videos.update PUTs (YT-3), +1 because the upload PUT became status-query + chunk PUTs: 16.
    // 5b: +1 the native read seam's youTubeGet call (G F2): 17.
    // 5b-pre: -1 that seam call (metered now; METERED_SEAM pins it), -1 the legacy reply POST (removed): 15.
    // PL-265: -1 the legacy fetchComments commentThreads read (metered now, through readSeamFor): 14.
    expect(CALL_SITE_PINS).toHaveLength(14);
  });

  it('every pending entry names an owner and the package it moves in', () => {
    for (const p of PENDING_MIGRATION) {
      expect(['SOCIAL-3E', 'YT-01']).toContain(p.owner);
      expect(p.movesIn.length).toBeGreaterThan(0);
    }
  });

  // 5b-pre: the decorator's own accepted call. The native read seam's youTubeGet call lives in ONE unmetered inner read,
  // and that inner read is referenced exactly ONCE: as the argument of meteredYouTubeRead(...). A second reference
  // (an unmetered use of the inner read) or a call moved out of it fails.
  it('METERED_SEAM: the native seam reaches youTubeGet only through meteredYouTubeRead', () => {
    const file = 'backend/services/platformAdapters/youtubeAdapter.ts';
    const src = read(file);
    expect(src).toMatch(/const unmeteredYouTubeRead: YouTubeRead = \(resource, params, token, signal\) =>\s+youTubeGet\(resource, params, token, signal,/);
    expect(src.split('youTubeGet(resource, params, token, signal,').length - 1).toBe(1);
    expect(identifierUses(file, src, 'unmeteredYouTubeRead')).toBe(1);
    expect(src).toContain('meteredYouTubeRead({ companyId: company }, unmeteredYouTubeRead)');
  });
  // G on 5271b3d73 (N3): youTubeGet itself is pinned at its current identifier count. PL-265: 3 -> 2 (its declaration
  // and the metered seam's inner read; the legacy fetchComments read now goes through readSeamFor). A new call site,
  // metered or not, fails here.
  it('METERED_SEAM (N3): youTubeGet has exactly 2 identifier uses in the adapter', () => {
    const file = 'backend/services/platformAdapters/youtubeAdapter.ts';
    expect(identifierUses(file, read(file), 'youTubeGet')).toBe(2);
  });
  // PL-265: the legacy comment read is metered: fetchComments reads through readSeamFor, never youTubeGet directly.
  it('PL-265: fetchComments reads commentThreads through the metered seam', () => {
    const src = read('backend/services/platformAdapters/youtubeAdapter.ts');
    expect(src).toContain("const read = readSeamFor(params.organizationId, {}, 'youtubeAdapter.fetchComments');");
    expect(src).toContain("data = await read('commentThreads', query, params.accessToken, signal);");
  });
  it('RED CONTROL (N3): a planted youTubeGet call changes its count', () => {
    const src = read('backend/services/platformAdapters/youtubeAdapter.ts') + "\nexport const leak2 = () => youTubeGet('videos', {}, 't', new AbortController().signal, 'posts');\n";
    expect(identifierUses('x.ts', src, 'youTubeGet')).toBe(3);
  });
  it('RED CONTROL (METERED_SEAM): a second, unmetered use of the inner read changes its count', () => {
    const src = read('backend/services/platformAdapters/youtubeAdapter.ts') + '\nexport const leak = unmeteredYouTubeRead;\n';
    expect(identifierUses('x.ts', src, 'unmeteredYouTubeRead')).toBe(2);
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
  it('RED CONTROL (N-a): a split URL (host and youtube/v3 in separate pieces) is flagged', () => {
    const src = "const h = 'https://www.googleapis.com/'; const p = 'youtube' + '/v3/search';\nconst q = 'https://www.googleapis.com/youtube' + '/v3';\n";
    expect(splitPieceOccurrences('backend/x.ts', src).length).toBeGreaterThan(0);
  });
  it('RED CONTROL (N-a): a NEW use of a listed URL constant changes the count', () => {
    const src = read('backend/services/platformAdapters/youtubeAdapter.ts') + "\nexport const planted = () => fetch(`${YOUTUBE_API}/search`);\n";
    expect(identifierUses('x.ts', src, 'YOUTUBE_API')).toBe(URL_CONSTANT_USES[0].uses + 1);
  });
  it('CONTROL: an OAuth scope URL (googleapis.com/auth/youtube) is not a split piece', () => {
    expect(splitPieceOccurrences('x.ts', "const s = 'https://www.googleapis.com/auth/youtube.readonly';\n")).toEqual([]);
  });
  it('CONTROL: comments are not occurrences; the ledger module is exempt', () => {
    expect(literalOccurrences('x.ts', '// https://www.googleapis.com/youtube/v3/videos\n/* youtube/v3 */\n')).toEqual([]);
    expect(noBypassProblems([{ file: LEDGER_MODULE, line: 1, text: 'https://www.googleapis.com/youtube/v3/x' }], [])).toEqual([]);
  });
});
