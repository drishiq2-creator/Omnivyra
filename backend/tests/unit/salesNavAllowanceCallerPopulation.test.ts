/**
 * POPULATION PIN for the Sales Navigator allowance (20270316000100, owner option (a), coordinator gate 2026-12-08).
 *
 * After 100, public.salesnav_allowance_limits counts a Company Admin attestation while its stamped TPIG acceptance is
 * live + approved + at the attested version; it cannot see whether that TEXT is still the catalogue's current one. The
 * Node seat-evidence adapter (seatEvidence.ts -> governanceService.findCurrentAcceptance) checks the text, inside the
 * account gate of the execution governance. So EVERY use of the database allowance that AUTHORISES an acquisition or an
 * import must run behind that governance. This suite pins:
 *   1. the population: every NON-test source file of the repository (git grep via helpers/sourcePopulation.ts, which
 *      honours .gitignore and sees untracked files) that names the RPCs or calls the two store wrappers - anything new
 *      fails until classified here; candidates come from git grep, the count is taken on CODE only (comments dropped);
 *   2. a coverage floor (scannedSourceCount), so an empty search is never vacuous;
 *   3. the order: in loop.ts the execution governance runs BEFORE reserveSalesNavQuota (decideNextPage) and BEFORE
 *      allowanceStatusToday (submitPage); the production governance includes the account gate by default;
 *   4. the SQL population: only salesnav_allowance_reserve / salesnav_allowance_status call salesnav_allowance_limits
 *      (migration files; the package replay confirms it in pg_proc / pg_views);
 *   5. a FAILING CONTROL: a caller in a fixture file outside the repository (extraFiles) is reported as unclassified.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filesMatching, repoRoot, scannedSourceCount } from '../helpers/sourcePopulation';

const ROOT = repoRoot();

/**
 * ONE git grep (a POSIX ERE; the helper's per-pattern cache then serves every test of this file from that single
 * search) finds the candidate files; the exact count per pattern is taken on their CODE only (comments dropped).
 */
const CANDIDATES_ERE = 'salesnav_allowance_(limits|reserve|status)|reserveSalesNavQuota|allowanceStatusToday';
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['rpc:salesnav_allowance_limits', /['"`]salesnav_allowance_limits['"`]/g],
  ['rpc:salesnav_allowance_reserve', /['"`]salesnav_allowance_reserve['"`]/g],
  ['rpc:salesnav_allowance_status', /['"`]salesnav_allowance_status['"`]/g],
  ['call:reserveSalesNavQuota', /(?<!function\s)\breserveSalesNavQuota\s*\(/g],
  ['call:allowanceStatusToday', /(?<!function\s)\ballowanceStatusToday\s*\(/g],
];

/** Code only: block comments and line comments are dropped (comments name the functions all over). */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, '$1')).join('\n');
}

/** `<repo-relative file> <pattern name>` -> number of code-only matches, over git grep's candidates (+ extraFiles). */
function callers(extraFiles: readonly string[] = []): Record<string, number> {
  const out: Record<string, number> = {};
  for (const rel of filesMatching(CANDIDATES_ERE, { extraFiles })) {
    const code = codeOf(fs.readFileSync(path.isAbsolute(rel) ? rel : path.join(ROOT, rel), 'utf8'));
    for (const [name, re] of PATTERNS) {
      const n = (code.match(re) ?? []).length;
      if (n > 0) out[`${rel} ${name}`] = (out[`${rel} ${name}`] ?? 0) + n;
    }
  }
  return out;
}

/**
 * THE allow-list. 'authorising' = uses the database allowance to reserve or import, and is pinned to run behind the
 * execution governance (TPIG + the account gate with the seat-evidence adapter). 'display' = shows figures only; it
 * never authorises an acquisition or an import. 'wrapper' / 'type' = the store's RPC names / the contract's interface.
 * 'tooling' = a string in test tooling, no call.
 */
const ALLOWED: Record<string, { count: number; kind: 'authorising' | 'display' | 'wrapper' | 'type' | 'tooling'; why: string }> = {
  'backend/services/salesNav/store.ts rpc:salesnav_allowance_reserve': { count: 1, kind: 'wrapper', why: 'RESERVE const used only by reserveSalesNavQuota' },
  'backend/services/salesNav/store.ts rpc:salesnav_allowance_status': { count: 1, kind: 'wrapper', why: 'STATUS const used only by allowanceStatusToday' },
  'backend/services/salesNav/contract.ts call:reserveSalesNavQuota': { count: 1, kind: 'type', why: 'interface member, no call' },
  'backend/services/salesNav/loop.ts call:reserveSalesNavQuota': { count: 1, kind: 'authorising', why: 'decideNextPage, after evaluateExecutionGovernance (order pinned below)' },
  'backend/services/salesNav/loop.ts call:allowanceStatusToday': { count: 1, kind: 'authorising', why: 'submitPage import check, after evaluateExecutionGovernance (order pinned below)' },
  'backend/apiHandlers/salesNav/extensionRoutes.ts call:allowanceStatusToday': { count: 1, kind: 'display', why: '/api/salesnav/status popup figures only' },
  'backend/apiHandlers/salesNav/allocationRoutes.ts call:allowanceStatusToday': { count: 1, kind: 'display', why: 'Company Admin allocation view figures only' },
  'backend/services/salesNav/accountEligibilityRead.ts call:allowanceStatusToday': { count: 1, kind: 'display', why: 'readiness read, beside the seat-evidence adapter read' },
  'scripts/salesnav/render-synthetic-acceptance-report.js rpc:salesnav_allowance_status': { count: 1, kind: 'tooling', why: 'report sentence (a string), no call' },
  'scripts/salesnav/synthetic-acceptance-mutants.js call:reserveSalesNavQuota': { count: 1, kind: 'tooling', why: 'mutant `from` source text for loop.ts (a string), no call' },
};
const allowedCounts = () => Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.count]));

describe('salesnav allowance: caller population (option (a) gate)', () => {
  it('coverage floor: the search really covers the repository source (git ls-files, non-test)', () => {
    expect(scannedSourceCount()).toBeGreaterThan(2000);
  });

  it('every caller is classified; nothing new, nothing missing', () => {
    expect(callers()).toEqual(allowedCounts());
  }, 300_000);   // git grep is seconds on a normal disk; minutes on a RAM-starved laptop

  it('nothing calls salesnav_allowance_limits directly from the app (only the two SQL functions do)', () => {
    expect(Object.keys(callers()).filter((k) => k.endsWith('rpc:salesnav_allowance_limits'))).toEqual([]);
  });

  it('loop.ts: the execution governance runs BEFORE the reservation and BEFORE the import allowance read', () => {
    const src = codeOf(fs.readFileSync(path.join(ROOT, 'backend/services/salesNav/loop.ts'), 'utf8'));
    const body = (fn: string) => {
      const start = src.indexOf(`export async function ${fn}(`);
      expect(start).toBeGreaterThan(-1);
      const next = src.indexOf('\nexport ', start + 10);
      return src.slice(start, next < 0 ? undefined : next);
    };
    const next = body('decideNextPage');
    expect(next.indexOf('evaluateExecutionGovernance(')).toBeGreaterThan(-1);
    expect(next.indexOf('evaluateExecutionGovernance(')).toBeLessThan(next.indexOf('reserveSalesNavQuota('));
    expect(next).toMatch(/if \(gov\.decision !== 'open'\)/);
    const submit = body('submitPage');
    expect(submit.indexOf('evaluateExecutionGovernance(')).toBeGreaterThan(-1);
    expect(submit.indexOf('evaluateExecutionGovernance(')).toBeLessThan(submit.indexOf('allowanceStatusToday('));
  });

  it('the production governance includes the account gate (the seat-evidence adapter) by default', () => {
    const g = codeOf(fs.readFileSync(path.join(ROOT, 'backend/services/automationControlPlane/executionGovernance.ts'), 'utf8'));
    expect(g).toMatch(/return withAccountEligibility\(tpigSalesNavGovernance\(\), deps\)/);
    expect(g).toMatch(/deps\.governance \?\? salesNavProductionGovernance\(/);
    const a = codeOf(fs.readFileSync(path.join(ROOT, 'backend/services/salesNav/accountEligibilityGate.ts'), 'utf8'));
    expect(a).toMatch(/deps\.subscription \?\? seatEvidenceSubscriptionPort\(/);
  });

  it('SQL population: only salesnav_allowance_reserve and salesnav_allowance_status call salesnav_allowance_limits', () => {
    const dir = path.join(ROOT, 'supabase', 'migrations');
    const found: string[] = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      if (!sql.includes('salesnav_allowance_limits')) continue;
      const re = /CREATE (?:OR REPLACE )?(?:FUNCTION|VIEW|MATERIALIZED VIEW) ([a-z_.]+)[\s\S]*?(?=\nCREATE (?:OR REPLACE )?(?:FUNCTION|VIEW|MATERIALIZED VIEW) |$)/g;
      for (const m of sql.matchAll(re)) {
        if (m[1] !== 'public.salesnav_allowance_limits' && /FROM public\.salesnav_allowance_limits\(/.test(m[0])) found.push(`${f.slice(0, 14)} ${m[1]}`);
      }
    }
    expect(found).toEqual(['20270316000050 public.salesnav_allowance_reserve', '20270316000050 public.salesnav_allowance_status']);
  });

  it('FAILING CONTROL: a new caller outside the allow-list is reported (fixture file via extraFiles)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-pop-'));
    const fixture = path.join(tmp, 'sneaky.ts');
    try {
      fs.writeFileSync(fixture,
        "import { rpc } from 'x';\nexport const f = () => rpc('salesnav_allowance_limits', {});\n// rpc('salesnav_allowance_reserve') in a comment is ignored\n");
      const found = callers([fixture]);
      const extra = Object.keys(found).filter((k) => !(k in ALLOWED));
      expect(extra).toHaveLength(1);
      expect(extra[0]).toMatch(/sneaky\.ts rpc:salesnav_allowance_limits$/);
      expect(found).not.toEqual(allowedCounts());
      expect(Object.keys(found).some((k) => /sneaky\.ts rpc:salesnav_allowance_reserve$/.test(k))).toBe(false);   // comment-only
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
