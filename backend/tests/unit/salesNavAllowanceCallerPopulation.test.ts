/**
 * POPULATION PIN for the Sales Navigator allowance (20270316000100, owner option (a), coordinator gate 2026-12-08).
 *
 * After 100, public.salesnav_allowance_limits counts a Company Admin attestation while its stamped TPIG acceptance is
 * live + approved + at the attested version; it cannot see whether that TEXT is still the catalogue's current one. The
 * Node seat-evidence adapter (seatEvidence.ts -> governanceService.findCurrentAcceptance) checks the text, inside the
 * account gate of the execution governance. So EVERY use of the database allowance that AUTHORISES an acquisition or an
 * import must run behind that governance. This suite pins:
 *   1. the population: every caller of the allowance in backend / pages / lib / components / scripts (tests excluded),
 *      matched on the RPC names and on the two store wrappers; anything new fails until classified here;
 *   2. the order: in loop.ts the execution governance runs BEFORE reserveSalesNavQuota (decideNextPage) and BEFORE
 *      allowanceStatusToday (submitPage);
 *   3. the SQL population: only salesnav_allowance_reserve / salesnav_allowance_status call salesnav_allowance_limits
 *      (migration files; the package replay confirms it in pg_proc / pg_views);
 *   4. a FAILING CONTROL: a temporary caller file is reported as an unclassified caller.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..', '..');
const SCAN_DIRS = ['backend', 'pages', 'lib', 'components', 'scripts'];
const EXCLUDE = /(^|[\\/])(node_modules|\.next|tests|__tests__)([\\/]|$)|\.test\.[jt]sx?$/;
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['rpc:salesnav_allowance_limits', /['"`]salesnav_allowance_limits['"`]/g],
  ['rpc:salesnav_allowance_reserve', /['"`]salesnav_allowance_reserve['"`]/g],
  ['rpc:salesnav_allowance_status', /['"`]salesnav_allowance_status['"`]/g],
  ['call:reserveSalesNavQuota', /(?<!function\s)\breserveSalesNavQuota\s*\(/g],
  ['call:allowanceStatusToday', /(?<!function\s)\ballowanceStatusToday\s*\(/g],
];

/** Code only: line comments and block-comment lines are dropped (comments name the functions all over). */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, '$1')).join('\n');
}

export function scanCallers(root: string, dirs: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (EXCLUDE.test(rel)) continue;
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name)) {
        const code = codeOf(fs.readFileSync(p, 'utf8'));
        for (const [name, re] of PATTERNS) {
          const n = (code.match(re) ?? []).length;
          if (n > 0) out[`${rel} ${name}`] = (out[`${rel} ${name}`] ?? 0) + n;
        }
      }
    }
  };
  for (const d of dirs) walk(path.join(root, d));
  return out;
}

/**
 * THE allow-list. 'authorising' = uses the database allowance to reserve or import, and is pinned to run behind the
 * execution governance (TPIG + the account gate with the seat-evidence adapter). 'display' = shows figures only; it
 * never authorises an acquisition or an import. 'wrapper' / 'type' = the store's RPC names / the contract's interface.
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

let cached: Record<string, number> | null = null;
const repoCallers = () => (cached ??= scanCallers(ROOT, SCAN_DIRS));   // one walk of the repository per run

describe('salesnav allowance: caller population (option (a) gate)', () => {
  it('every caller is classified; nothing new, nothing missing', () => {
    const found = repoCallers();
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.count])));
  }, 600_000);   // walks the whole source tree once

  it('nothing calls salesnav_allowance_limits directly from the app (only the two SQL functions do)', () => {
    const found = repoCallers();
    expect(Object.keys(found).filter((k) => k.endsWith('rpc:salesnav_allowance_limits'))).toEqual([]);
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
    const callers: string[] = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const re = /CREATE (?:OR REPLACE )?(?:FUNCTION|VIEW|MATERIALIZED VIEW) ([a-z_.]+)[\s\S]*?(?=\nCREATE (?:OR REPLACE )?(?:FUNCTION|VIEW|MATERIALIZED VIEW) |$)/g;
      for (const m of sql.matchAll(re)) {
        if (m[1] !== 'public.salesnav_allowance_limits' && /FROM public\.salesnav_allowance_limits\(/.test(m[0])) callers.push(`${f.slice(0, 14)} ${m[1]}`);
      }
    }
    expect(callers).toEqual(['20270316000050 public.salesnav_allowance_reserve', '20270316000050 public.salesnav_allowance_status']);
  });

  it('FAILING CONTROL: a new caller outside the allow-list is reported (temporary fixture caller)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-pop-'));
    try {
      fs.mkdirSync(path.join(tmp, 'backend', 'services'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'backend', 'services', 'sneaky.ts'),
        "import { rpc } from 'x';\nexport const f = () => rpc('salesnav_allowance_limits', {});\n// rpc('salesnav_allowance_reserve') in a comment is ignored\n");
      const found = scanCallers(tmp, SCAN_DIRS);
      expect(found).toEqual({ 'backend/services/sneaky.ts rpc:salesnav_allowance_limits': 1 });
      expect(Object.keys(found).every((k) => k in ALLOWED)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
