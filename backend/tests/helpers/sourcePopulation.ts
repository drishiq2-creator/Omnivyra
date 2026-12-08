/**
 * Shared source scanner for POPULATION tests ("every caller of X is on an allow-list").
 *
 * Searches with `git grep -l --untracked -E` (native, one process, honours .gitignore, so node_modules / .next / dist /
 * coverage are never read; --untracked also sees a new, not-yet-committed caller and a planted control fixture) over the
 * source extensions .ts .tsx .js .mjs .cjs. Results are cached per pattern for the test file. Measured 2026-12-08: a
 * Node read of all ~11k source files took 6 min on a RAM-starved laptop, git grep ~2 min there and seconds on a normal
 * disk, git ls-files 4 s. Never walk the tree in Node.
 *
 * Patterns are POSIX ERE strings (git grep -E). Keep them simple (literal names, \. escapes, [..] classes, alternation):
 * the same string is compiled as a JS RegExp for `extraFiles` (the failing-control hook for fixtures outside the repo).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export const SOURCE_GLOBS: readonly string[] = Object.freeze(['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs']);
const EXCLUDED_DIR_SEGMENTS = new Set(['node_modules', '.next', 'dist', 'coverage', '.git']);

/** The repository root (the directory holding .git), resolved from this file. */
export function repoRoot(): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
}

/** Is a repo-relative path a test file/dir (excluded from production-caller scans by default)? */
export function isTestPath(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  return /(^|\/)(tests?|__tests__|__mocks__)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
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

/** Every source file (tests included) whose text matches the ERE, via git grep. Cached per pattern. */
function grepAll(ere: string): string[] {
  const c = cache();
  const hit = c.grep.get(ere);
  if (hit) return hit;
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-l', '-z', '--untracked', '-E', '-e', ere, '--', ...SOURCE_GLOBS], {
      cwd: c.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    // git grep exits 1 when nothing matches; anything else is a real failure and must not read as "no callers"
    const status = (e as { status?: number }).status;
    if (status !== 1) throw e;
  }
  const files = out.split('\0').filter((rel) => rel && !excludedDir(rel)).sort();
  c.grep.set(ere, files);
  return files;
}

/**
 * Repo-relative paths of NON-test source files matching the ERE (tests too with includeTests), plus any matching
 * `extraFiles` (absolute or repo-relative fixture paths, read directly - the failing-control hook). Sorted.
 */
export function filesMatching(ere: string, opts: { extraFiles?: readonly string[]; includeTests?: boolean } = {}): string[] {
  const root = cache().root;
  const hits = new Set(grepAll(ere).filter((rel) => opts.includeTests || !isTestPath(rel)));
  const js = new RegExp(ere);
  for (const extra of opts.extraFiles ?? []) {
    const abs = path.isAbsolute(extra) ? extra : path.join(root, extra);
    if (js.test(fs.readFileSync(abs, 'utf8'))) hits.add(path.relative(root, abs).replace(/\\/g, '/'));
  }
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
