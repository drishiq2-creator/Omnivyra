/**
 * PL-250 (G N1 on the Threads TPIG fix, CT 2026-12-11): the social umbrella's scopes must cover EVERY scope a social
 * or community connection can request at the gate AND every threads_* permission the app can hold, because the
 * Threads persist gate checks the scopes actually GRANTED (Meta can grant more than were requested) and an uncovered
 * scope fails closed (scope_not_accepted).
 *
 * The requested scopes are read from SOURCE, not re-typed: every `requestedScopes` passed next to a social:/community:
 * provider key under pages/api is resolved to its literal array (in the same file, or through a named import). A
 * constant the scanner cannot resolve FAILS the pin - it is never skipped.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import { ALL_REQUESTED_SCOPES } from '../helpers/tpigGateHarness';

const ROOT = path.resolve(__dirname, '../../..');

/** Meta's Threads permissions (developers.facebook.com/docs/permissions, T section + /docs/threads/get-started, 2026-12-11). */
export const THREADS_PERMISSIONS: readonly string[] = [
  'threads_basic', 'threads_business_basic', 'threads_content_publish', 'threads_delete', 'threads_keyword_search',
  'threads_location_tagging', 'threads_manage_insights', 'threads_manage_mentions', 'threads_manage_replies',
  'threads_profile_discovery', 'threads_read_replies', 'threads_share_to_instagram',
];

const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walk(p) : /\.tsx?$/.test(e.name) ? [p] : [];
});

/**
 * The string literals of `const NAME ... = [ ... ];` in `source`, or null when NAME is not defined there. G N3: the
 * list must be ONLY single-quoted literals, commas, whitespace and comments - a spread, a double-quoted string or a
 * constant THROWS (it would otherwise drop a scope silently).
 */
export function literalArray(source: string, name: string): string[] | null {
  const m = source.match(new RegExp(`const ${name}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\]`));
  if (!m) return null;
  const leftover = m[1].replace(/'[^'\\\n]*'/g, '').replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/[\s,]/g, '');
  if (leftover) throw new Error(`scope coverage: ${name} is not a plain list of single-quoted literals (found '${leftover.slice(0, 40)}')`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/** Resolve NAME in `file`: a local literal array, else follow `import { NAME } from '...'` one module down. */
export function resolveScopes(file: string, source: string, name: string, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): string[] {
  const local = literalArray(source, name);
  if (local) return local;
  const imp = source.match(new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'([^']+)'`));
  if (imp) {
    const base = path.resolve(path.dirname(file), imp[1]);
    for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(cand)) {
        const there = literalArray(read(cand), name);
        if (there) return there;
      }
    }
  }
  throw new Error(`scope coverage: cannot resolve ${name} in ${path.relative(ROOT, file)} (update the scanner; never skip)`);
}

/** Every scope constant passed as requestedScopes in a gate call naming a social:/community: provider. */
export function requestedScopeNames(source: string): string[] {
  if (!/providerKey:\s*'(social|community):/.test(source)) return [];
  const names = new Set<string>();
  for (const m of source.matchAll(/requestedScopes:\s*([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  if (/requestedScopes\s*[},]/.test(source)) {
    const decl = source.match(/const requestedScopes\s*=\s*([^;]+);/);
    if (!decl) throw new Error('scope coverage: shorthand requestedScopes without a local declaration');
    for (const m of decl[1].matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)) names.add(m[1]);
  }
  return [...names];
}

function requestedSocialScopes(): { scopes: Set<string>; sites: string[] } {
  const scopes = new Set<string>();
  const sites: string[] = [];
  for (const f of walk(path.join(ROOT, 'pages/api'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const name of requestedScopeNames(src)) {
      sites.push(`${path.relative(ROOT, f).replace(/\\/g, '/')}:${name}`);
      for (const s of resolveScopes(f, src, name)) scopes.add(s);
    }
  }
  return { scopes, sites };
}

describe('PL-250: the social umbrella covers every scope a social connection can request or be granted', () => {
  const umbrella = getAgreementCatalogue().agreements.get('social-platforms')!;
  const covered = new Set(umbrella.scopes);
  const { scopes, sites } = requestedSocialScopes();

  it('the scan finds the social and community start routes (not vacuous)', () => {
    expect(sites.length).toBeGreaterThanOrEqual(10);
    expect(sites.join(' ')).toMatch(/auth\/linkedin\.ts:LINKEDIN_SCOPES/);
    expect(sites.join(' ')).toMatch(/community-ai\/connectors\/meta\/auth\.ts:(INSTAGRAM|FACEBOOK)_SCOPES/);
    expect(scopes.size).toBeGreaterThanOrEqual(30);
  });
  it('every requested scope is covered by the umbrella', () => {
    expect([...scopes].filter((s) => !covered.has(s))).toEqual([]);
  });
  it('every threads_* permission Meta can grant is covered (a granted extra never fails closed)', () => {
    expect(THREADS_PERMISSIONS.filter((s) => !covered.has(s))).toEqual([]);
  });
  it('PL-250 (C3, with the Threads fix merged): every scope the Threads start route requests (THREADS_OAUTH_SCOPES) is covered, and the scan found that route', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { THREADS_OAUTH_SCOPES } = require('../../services/threadsOAuthService');
    expect(THREADS_OAUTH_SCOPES.length).toBeGreaterThan(0);
    expect((THREADS_OAUTH_SCOPES as string[]).filter((s) => !covered.has(s))).toEqual([]);
    expect(sites.join(' ')).toMatch(/auth\/threads\.ts:THREADS_OAUTH_SCOPES/);
  });
  it('the gate-test harness acceptance scopes are covered too', () => {
    expect(ALL_REQUESTED_SCOPES.filter((s) => !covered.has(s))).toEqual([]);
  });
  it('failing controls: a new uncovered scope is reported; an unresolvable constant throws; shorthand without a declaration throws', () => {
    const src = "const NEW_SCOPES: readonly string[] = ['threads_basic', 'brand_new_scope'];\nassert({ providerKey: 'social:threads', requestedScopes: NEW_SCOPES });";
    const names = requestedScopeNames(src);
    expect(names).toEqual(['NEW_SCOPES']);
    expect(resolveScopes('x.ts', src, 'NEW_SCOPES').filter((s) => !covered.has(s))).toEqual(['brand_new_scope']);
    expect(() => resolveScopes(path.join(ROOT, 'pages/api/x.ts'), "assert({ providerKey: 'social:x', requestedScopes: MISSING })", 'MISSING')).toThrow(/cannot resolve MISSING/);
    expect(() => requestedScopeNames("assert({ providerKey: 'social:x', requestedScopes })")).toThrow(/shorthand/);
    expect(requestedScopeNames("assert({ providerKey: 'crm:hubspot', requestedScopes: CRM })")).toEqual([]);
  });
  it('G N3 failing controls: a spread, a double-quoted string or a constant inside the list THROWS (never a silent drop)', () => {
    expect(() => literalArray("const A: readonly string[] = ['a', ...OTHER];", 'A')).toThrow(/plain list/);
    expect(() => literalArray('const A = [\'a\', "b"];', 'A')).toThrow(/plain list/);
    expect(() => literalArray("const A = ['a', SOME_SCOPE];", 'A')).toThrow(/plain list/);
    expect(literalArray("const A: readonly string[] = [\n  'a', // why\n  'b', /* c */\n];", 'A')).toEqual(['a', 'b']);
    expect(literalArray('const B = 1;', 'A')).toBeNull();
  });
});
