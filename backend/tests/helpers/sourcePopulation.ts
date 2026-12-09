/**
 * Shared source scanner for POPULATION tests ("every caller of X is on an allow-list").
 *
 * Searches with `git grep -l --untracked -E` (native, one process, honours .gitignore, so node_modules / .next / dist /
 * coverage are never read; --untracked also sees a new, not-yet-committed caller and a planted control fixture) over the
 * source extensions .ts .tsx .js .mjs .cjs. Results are cached per pattern for the test file. Measured 2026-12-08: a
 * Node read of all ~11k source files took 6 min on a RAM-starved laptop, git grep ~2 min there and seconds on a normal
 * disk, git ls-files 4 s. Never walk the tree in Node. Prefer ONE alternation pattern per test file over many patterns
 * (each distinct pattern is one full-repo git grep).
 *
 * Patterns are POSIX ERE strings (git grep -E). Keep them simple (literal names, \. escapes, [..] classes, alternation):
 * the same string is compiled as a JS RegExp for `extraFiles` (the failing-control hook for fixtures outside the repo).
 *
 * TEST CODE (excluded from production-caller scans unless includeTests): ONLY the real test roots - backend/tests/**,
 * any __tests__/** and __mocks__/** directory, and files named *.test.* / *.spec.*. A directory merely NAMED test or
 * tests elsewhere (e.g. features/tests-export/foo.ts, scripts/tests/x.ts) is production code and IS scanned.
 *
 * SQL: sqlFilesMatching(ere) scans supabase/migrations/**\/*.sql (rollbacks included) the same way, so a pin can assert
 * that an RPC name appears only in its own migration (CREATE / GRANT / REVOKE / COMMENT / DROP) and is never called by
 * another migration. Its scope is supabase/migrations/** ONLY: it does NOT see supabase/functions (edge functions),
 * seed files or any other .sql outside supabase/migrations, nor SQL embedded in TS / JS strings (those are source
 * files: pin them with filesMatching on the function / table name).
 *
 * SQL TEXT vs SQL CODE: sqlCode(sql) returns what can EXECUTE, offsets kept (see its own comment for the full rules):
 * comments blanked; a single-quoted literal's text blanked ONLY where it is never executed (a RAISE message,
 * to_regprocedure('...'), '...'::regprocedure, COMMENT ON ... IS, a pure signature 'f(uuid, text)') and KEPT
 * everywhere else (EXECUTE '...', a pg_cron job, LANGUAGE sql AS '...' run their text - G-100 A-1); dollar-quoted
 * bodies lexed as code, a dollar-quoted TEXT that does not lex kept raw. It THROWS (SqlLexError) on input that ends
 * inside a literal / identifier / comment / dollar quote, never blanking to EOF (G-100 A-2). Count calls with
 * sqlCallMatches(text, /.../g) - the union of the raw and lexed views of runnable text (monotone relative to the raw view; see its KNOWN LIMITS) - never with
 * a regex over the raw file (G NB-B1). Fail-closed: prose in another literal reads as code - pin it by exact file:line.
 *
 * LIMITS - what a text scan cannot pin, and must therefore NOT be done for pinned functions / tables:
 *  - DYNAMICALLY BUILT NAMES. rpc(`salesnav_${x}`), rpc(prefix + name), a name assembled from config or an import, or a
 *    table name held in another module's constant: the literal never appears in the caller, so the pin cannot see it.
 *    Pinned RPCs and tables must be referenced by their full literal name at the call site.
 *  - RAW SQL CALL FORM. A raw SQL caller of a set-returning or composite-returning function must use
 *    `SELECT * FROM f(...)`, NEVER `SELECT (f(...)).*`: the latter evaluates the function once per output column (a
 *    writer RPC would write several times). Pins may assert the call form; reviews must check it.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export const SOURCE_GLOBS: readonly string[] = Object.freeze(['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs']);
export const SQL_PATHSPEC = ':(glob)supabase/migrations/**/*.sql';
const EXCLUDED_DIR_SEGMENTS = new Set(['node_modules', '.next', 'dist', 'coverage', '.git']);

/** The repository root (the directory holding .git), resolved from this file. */
export function repoRoot(): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
}

/**
 * Is a repo-relative path test code (excluded from production-caller scans by default)? ONLY backend/tests/**, any
 * __tests__/** or __mocks__/** directory, and *.test.* / *.spec.* files. A directory merely named test / tests
 * elsewhere is NOT test code.
 */
export function isTestPath(rel: string): boolean {
  const p = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return /^backend\/tests\//.test(p) || /(^|\/)(__tests__|__mocks__)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
}

const excludedDir = (rel: string) => rel.split('/').some((seg) => EXCLUDED_DIR_SEGMENTS.has(seg));

type Cache = { root: string; grep: Map<string, string[]>; count?: number };
const CACHE_KEY = '__omnivyraSourcePopulationCache__';
function cache(): Cache {
  const g = globalThis as unknown as Record<string, Cache | undefined>;
  const root = repoRoot();
  const c = g[CACHE_KEY];
  if (c && c.root === root) return c;
  const fresh: Cache = { root, grep: new Map() };
  g[CACHE_KEY] = fresh;
  return fresh;
}

/** Every file under the pathspecs whose text matches the ERE, via git grep. Cached per (pathspecs, pattern). */
function grepAll(ere: string, pathspecs: readonly string[]): string[] {
  const c = cache();
  const key = pathspecs.join('\u0001') + '\u0000' + ere;
  const hit = c.grep.get(key);
  if (hit) return hit;
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-l', '-z', '--untracked', '-E', '-e', ere, '--', ...pathspecs], {
      cwd: c.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    // git grep exits 1 when nothing matches; anything else is a real failure and must not read as "no callers"
    const status = (e as { status?: number }).status;
    if (status !== 1) throw e;
  }
  const files = out.split('\0').filter((rel) => rel && !excludedDir(rel)).sort();
  c.grep.set(key, files);
  return files;
}

function addExtras(root: string, ere: string, hits: Set<string>, extraFiles: readonly string[] | undefined): void {
  const js = new RegExp(ere);
  for (const extra of extraFiles ?? []) {
    const abs = path.isAbsolute(extra) ? extra : path.join(root, extra);
    if (js.test(fs.readFileSync(abs, 'utf8'))) hits.add(path.relative(root, abs).replace(/\\/g, '/'));
  }
}

/**
 * Repo-relative paths of NON-test source files matching the ERE (tests too with includeTests), plus any matching
 * `extraFiles` (absolute or repo-relative fixture paths, read directly - the failing-control hook). Sorted.
 */
export function filesMatching(ere: string, opts: { extraFiles?: readonly string[]; includeTests?: boolean } = {}): string[] {
  const root = cache().root;
  const hits = new Set(grepAll(ere, SOURCE_GLOBS).filter((rel) => opts.includeTests || !isTestPath(rel)));
  addExtras(root, ere, hits, opts.extraFiles);
  return [...hits].sort();
}

/**
 * Repo-relative paths of migration SQL files (supabase/migrations/**\/*.sql, rollbacks included, untracked included)
 * matching the ERE, plus any matching `extraFiles` (the failing-control hook). Sorted.
 */
export function sqlFilesMatching(ere: string, opts: { extraFiles?: readonly string[] } = {}): string[] {
  const root = cache().root;
  const hits = new Set(grepAll(ere, [SQL_PATHSPEC]));
  addExtras(root, ere, hits, opts.extraFiles);
  return [...hits].sort();
}

/** Number of NON-test source files in scope (git ls-files; nothing is read) - a coverage floor, so an empty result is never vacuous. */
export function scannedSourceCount(): number {
  const c = cache();
  if (c.count !== undefined) return c.count;
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_GLOBS], {
    cwd: c.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  c.count = out.split('\0').filter((rel) => rel && !excludedDir(rel) && !isTestPath(rel)).length;
  return c.count;
}

/** sqlCode could not lex the SQL: it ends inside a literal, a quoted identifier, a block comment or a dollar quote. */
export class SqlLexError extends Error {}

// A literal is NEVER executed in these contexts, so its text is blanked (G-100 A-1: ONLY these; any other literal's
// content is kept as code - EXECUTE '...', cron.schedule(..., '...'), LANGUAGE sql AS '...' all run their text).
const NON_EXEC_BEFORE: readonly RegExp[] = [
  /\bRAISE\s+(?:EXCEPTION|NOTICE|WARNING|INFO|LOG|DEBUG)\s*$/i,                   // the RAISE message (format) text
  /\bRAISE\b[^;]*\bUSING\b[^;]*\b(?:MESSAGE|DETAIL|HINT|ERRCODE)\s*=\s*$/i,       // RAISE ... USING MESSAGE = '...'
  /\bto_reg(?:procedure|proc|class|type|namespace)\s*\(\s*$/i,                    // a look-up by name
  /\bCOMMENT\s+ON\b[^;]*\bIS\s*$/i,                                               // COMMENT ON ... IS '...'
];
const NON_EXEC_AFTER = /^\s*::\s*reg(?:procedure|proc|class|type)\b/i;            // '...'::regprocedure
const SIG_TYPE = '(?:uuid|text|integer|int|int2|int4|int8|bigint|smallint|boolean|bool|jsonb|json|date|timestamptz|timestamp|numeric|interval|bytea|oid)(?:\\s*\\[\\s*\\])?';
/** A literal that is only a signature, e.g. 'public.f(uuid, text)' (a FOREACH signature array): not runnable SQL. */
const PURE_SIGNATURE = new RegExp(`^\\s*(?:[A-Za-z_][\\w$]*\\.)?[A-Za-z_][\\w$]*\\s*\\(\\s*(?:${SIG_TYPE}(?:\\s*,\\s*${SIG_TYPE})*)?\\s*\\)\\s*$`, 'i');
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/**
 * SQL CODE: what can EXECUTE, with offsets kept (every removed character becomes a space; newlines are kept, so line
 * numbers survive). Removed: '--' line comments; '/* *\/' block comments (nested); the quote characters of "..."
 * identifiers (their names are kept, so "f"( still reads as f( ); and the text of a single-quoted literal ('...' with
 * '' escapes, E'...' with backslash escapes) ONLY in a context where it is never executed - a RAISE message
 * (or RAISE ... USING MESSAGE/DETAIL/HINT =), a to_regprocedure(...) / to_regclass(...) argument, a '...'::regprocedure
 * cast, a COMMENT ON ... IS text, or a literal that is only a signature ('public.f(uuid, text)'). Every OTHER literal
 * keeps its text RAW (only its two quote characters are blanked): EXECUTE '...', a pg_cron job, a LANGUAGE sql AS '...'
 * body run their text (G-100 A-1). Fail-closed: a prose literal elsewhere reads as code; pin it by file:line.
 * Not seen (dynamic-name limit above): a zero-argument signature literal 'f()' is blanked as a signature.
 * To COUNT CALLS use sqlCallMatches (below), never a regex over sqlCode alone: it also sees a quoted name or a
 * comment before "(" INSIDE runnable text (G-100h B-1), by the union rule.
 * Dollar-quoted strings ($$...$$, $tag$...$tag$) are lexed as code (function / DO bodies), each on its own: one that
 * does not lex as code (a dollar-quoted TEXT such as $c$don't$c$) is kept raw, never blanked (G-100 A-2).
 * THROWS SqlLexError when the input ends inside a literal, a quoted identifier, a block comment or a dollar quote:
 * a scanner must never silently blank the rest of a file (G-100 A-2).
 */
export function sqlCode(sql: string): string {
  return sqlView(sql, false);
}

/**
 * EVERY match of a call pattern in SQL CODE, by the UNION RULE for runnable literal text (CT decision 2026-12-09,
 * after G-100h B-1 / G-100h2): a match counts if it is found in EITHER view -
 *   - the RAW view (sqlCode: runnable literal text kept exactly as written), or
 *   - the LEXED view (runnable literal text lexed as SQL after same-length escape stand-ins, so a quoted name "f"( or a
 *     comment before "(" inside it reads as a call).
 * The result is MONOTONE RELATIVE TO THE RAW VIEW: lexing may only ADD matches, never remove one the raw view has, so
 * an imperfect stand-in (E'' \n, \x27, \047) cannot hide a call the raw text shows. A fragment that stops lexing
 * part-way (dynamic SQL split by ||, an adjacent-literal continuation) keeps what lexed BEFORE the error, and a dollar
 * quote left open inside a fragment is lexed to the fragment end (G-100h3). Over-counting prose inside runnable text
 * is the accepted, safe direction. Matches are merged by start offset; sorted. `re` must be a global RegExp; it is
 * copied per view, so a caller's reused regex (its lastIndex) never drops a match.
 * KNOWN LIMITS (no text scan can see these; see "LIMITS" in the file header): a fully dynamic name (built with ||,
 * format('%I'), a variable, config); a call whose name or "(" is produced by an escape only a runtime decode reveals
 * (e.g. a quote via \x27 / ' that changes the pairing, a surrogate-pair-adjacent E'' escape); anything not
 * present in the migration file's text (other files, edge functions, application code - pin those with filesMatching).
 */
export function sqlCallMatches(sql: string, re: RegExp): Array<{ index: number; line: number; text: string }> {
  if (!re.global) throw new Error('sqlCallMatches: the pattern must be global (/g)');
  const byIndex = new Map<number, string>();
  for (const view of [sqlView(sql, false), sqlView(sql, true)]) {
    for (const m of view.matchAll(new RegExp(re.source, re.flags))) if (!byIndex.has(m.index!)) byIndex.set(m.index!, m[0]);
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0])
    .map(([index, text]) => ({ index, line: sql.slice(0, index).split('\n').length, text }));
}

function sqlView(sql: string, lexRunnable: boolean): string {
  const out = sql.split('');
  lexSqlRange(sql, out, 0, sql.length, lexRunnable);
  return out.join('');
}

/**
 * LEXED view only: a RUNNABLE literal's text (EXECUTE '...', a pg_cron job, LANGUAGE sql AS '...') is lexed like a
 * dollar body after same-length escape stand-ins ('' -> " '", and in an E'' string \' -> " '", other \x -> "  "), so
 * offsets survive. The stand-ins are approximate (\n, \x27 ... are real characters at runtime), which is why the
 * lexed view is only ever UNIONED with the raw view (sqlCallMatches). A fragment that stops lexing part-way keeps
 * what lexed BEFORE the error (G-100h3 PARTIAL); the rest stays raw. A dollar quote with no closing tag inside the
 * fragment is lexed to the fragment end (fragment mode; the split body's other half is another fragment).
 */
function lexRunnableText(text: string, escapes: boolean, out: string[], at: number): void {
  const inner = (escapes ? text.replace(/\\./g, (m) => (m === "\\'" ? " '" : '  ')) : text).replace(/''/g, " '");
  const innerOut = inner.split('');
  try {
    lexSqlRange(inner, innerOut, 0, inner.length, true, true);
  } catch (e) {
    if (!(e instanceof SqlLexError)) throw e;
    // PARTIAL (G-100h3): keep everything that lexed before the error; the raw view still covers the rest
  }
  for (let k = 0; k < inner.length; k++) {
    // a blanked position becomes a space; the text's own characters (never the escape stand-ins) are kept
    if (innerOut[k] === ' ' && out[at + k] !== '\n' && out[at + k] !== '\r') out[at + k] = ' ';
  }
}

function lexSqlRange(sql: string, out: string[], from: number, to: number, lexRunnable: boolean, fragment = false): void {
  const blank = (k: number) => { if (k < to && out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
  const fail = (what: string, at: number) => {
    throw new SqlLexError(`sqlCode: input ends inside ${what} opened at line ${sql.slice(0, at).split('\n').length}`);
  };
  let i = from;
  while (i < to) {
    const c = sql[i];
    const d = i + 1 < to ? sql[i + 1] : '';
    if (c === '-' && d === '-') {
      while (i < to && sql[i] !== '\n') { blank(i); i++; }
      continue;
    }
    if (c === '/' && d === '*') {
      const at = i;
      let depth = 0;
      while (i < to) {
        if (sql[i] === '/' && i + 1 < to && sql[i + 1] === '*') { depth++; blank(i); blank(i + 1); i += 2; continue; }
        if (sql[i] === '*' && i + 1 < to && sql[i + 1] === '/') { depth--; blank(i); blank(i + 1); i += 2; if (depth === 0) break; continue; }
        blank(i); i++;
      }
      if (depth !== 0) fail('a block comment', at);
      continue;
    }
    if (c === '"') {
      const at = i;
      let j = i + 1;
      for (;;) {
        if (j >= to) fail('a quoted identifier', at);
        if (sql[j] === '"') { if (j + 1 < to && sql[j + 1] === '"') { j += 2; continue; } break; }
        j++;
      }
      blank(at); blank(j);
      i = j + 1;
      continue;
    }
    if (c === "'") {
      // E'...' (escape string): the E is its own token start, not the end of an identifier such as name'...'
      const escapes = i > from && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !(i - 1 > from && IDENT_CHAR.test(sql[i - 2]));
      const at = i;
      let j = i + 1;
      for (;;) {
        if (j >= to) fail('a string literal', at);
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") { if (j + 1 < to && sql[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      const tokenStart = escapes ? at - 1 : at;
      const before = out.slice(Math.max(from, tokenStart - 400), tokenStart).join('');
      const after = sql.slice(j + 1, Math.min(to, j + 40));
      const text = sql.slice(at + 1, j);
      const neverExecuted = NON_EXEC_BEFORE.some((re) => re.test(before)) || NON_EXEC_AFTER.test(after) || PURE_SIGNATURE.test(text);
      if (neverExecuted) { for (let k = at; k <= j; k++) blank(k); } else { blank(at); blank(j); if (lexRunnable) lexRunnableText(text, escapes, out, at + 1); }
      i = j + 1;
      continue;
    }
    if (c === '$' && !(i > from && IDENT_CHAR.test(sql[i - 1]))) {
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(sql);
      if (m && i + m[0].length <= to) {
        const tag = m[0];
        const start = i + tag.length;
        const close = sql.indexOf(tag, start);
        if (close < 0 || close + tag.length > to) {
          // a FRAGMENT of runnable text (lexed view only) may hold half a dollar body: lex it to the fragment end
          if (!fragment) fail(`a dollar quote ${tag}`, i);
          lexSqlRange(sql, out, start, to, lexRunnable, true);
          i = to;
          continue;
        }
        const saved = out.slice(start, close);
        try {
          lexSqlRange(sql, out, start, close, lexRunnable, fragment);
        } catch (e) {
          if (!(e instanceof SqlLexError)) throw e;
          for (let k = start; k < close; k++) out[k] = saved[k - start];   // dollar-quoted TEXT: kept raw (fail-closed)
        }
        i = close + tag.length;
        continue;
      }
    }
    i++;
  }
}
