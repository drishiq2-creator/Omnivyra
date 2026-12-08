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
 * SQL TEXT vs SQL CODE: sqlCode(sql) returns the SQL with '--' line comments, '/* *\/' block comments (nested too) and
 * SINGLE-QUOTED string literals ('...' with '' escapes; E'...' with backslash escapes) blanked out by spaces of the same
 * length (newlines kept, so offsets and line numbers survive). Dollar-quoted bodies ($$...$$ / $tag$...$tag$) are NOT
 * stripped - function and DO bodies live there and real calls are inside them; comments and literals INSIDE a body are
 * blanked like any other. Scan sqlCode(text), never the raw text: a RAISE / NOTICE message, a comment or a
 * to_regprocedure('...') string that NAMES a function is not a call of it (G NB-B1). Known limit: a dollar-quoted
 * string used as plain TEXT (e.g. $q$it's$q$) is scanned as code.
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

/**
 * SQL CODE only: '--' line comments, '/* *\/' block comments (nested) and single-quoted literals ('...' with '' escapes;
 * E'...' with backslash escapes) are replaced by spaces of the same length (newlines kept: offsets and line numbers
 * survive). Dollar-quoted bodies are NOT stripped (calls live there); comments and literals inside them are blanked.
 */
export function sqlCode(sql: string): string {
  const out = sql.split('');
  const n = sql.length;
  const blank = (k: number) => { if (k < n && out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
  const ident = /[A-Za-z0-9_$]/;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === '-' && d === '-') {
      while (i < n && sql[i] !== '\n') { blank(i); i++; }
      continue;
    }
    if (c === '/' && d === '*') {
      let depth = 0;
      while (i < n) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; blank(i); blank(i + 1); i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; blank(i); blank(i + 1); i += 2; if (depth === 0) break; continue; }
        blank(i); i++;
      }
      continue;
    }
    if (c === "'") {
      // E'...' (escape string): the E is its own token start, not the end of an identifier such as name'...'
      const escapes = i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !(i > 1 && ident.test(sql[i - 2]));
      blank(i); i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') { blank(i); blank(i + 1); i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { blank(i); blank(i + 1); i += 2; continue; }
          blank(i); i++;
          break;
        }
        blank(i); i++;
      }
      continue;
    }
    i++;
  }
  return out.join('');
}
