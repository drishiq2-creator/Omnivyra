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
 *   4. the SQL population (G NB-1): EVERY call of salesnav_allowance_limits in any migration or rollback (FROM, PERFORM,
 *      unqualified, any schema) is inside salesnav_allowance_reserve / salesnav_allowance_status, with a failing control;
 *      (migration files; the package replay confirms it in pg_proc / pg_views);
 *   5. a FAILING CONTROL: a caller in a fixture file outside the repository (extraFiles) is reported as unclassified.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filesMatching, repoRoot, scannedSourceCount, sqlCallMatches, sqlCode, sqlFilesMatching } from '../helpers/sourcePopulation';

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
const ALLOWED: Record<string, { count: number; kind: 'authorising' | 'display-checked' | 'wrapper' | 'type' | 'tooling'; why: string }> = {
  'backend/services/salesNav/store.ts rpc:salesnav_allowance_reserve': { count: 1, kind: 'wrapper', why: 'RESERVE const used only by reserveSalesNavQuota' },
  'backend/services/salesNav/store.ts rpc:salesnav_allowance_status': { count: 1, kind: 'wrapper', why: 'STATUS const used only by allowanceStatusToday' },
  'backend/services/salesNav/contract.ts call:reserveSalesNavQuota': { count: 1, kind: 'type', why: 'interface member, no call' },
  'backend/services/salesNav/loop.ts call:reserveSalesNavQuota': { count: 1, kind: 'authorising', why: 'decideNextPage, after evaluateExecutionGovernance (order pinned below)' },
  'backend/services/salesNav/loop.ts call:allowanceStatusToday': { count: 1, kind: 'authorising', why: 'submitPage import check, after evaluateExecutionGovernance (order pinned below)' },
  // Owner brief §7: every DISPLAY of the allowance applies the run gate's seat / agreement currency check first
  // (pinned below): /status and the allocation view through allowanceDisplay.allowanceForDisplay, the readiness read
  // through allowanceAfterCurrency over the adapter answer it already reads.
  'backend/services/salesNav/allowanceDisplay.ts call:allowanceStatusToday': { count: 1, kind: 'display-checked', why: 'allowanceForDisplay: the adapter read first, then allowanceAfterCurrency' },
  'backend/services/salesNav/accountEligibilityRead.ts call:allowanceStatusToday': { count: 1, kind: 'display-checked', why: 'readiness read: allowanceAfterCurrency(used0, s) before the view is built' },
  'scripts/salesnav/render-synthetic-acceptance-report.js rpc:salesnav_allowance_status': { count: 1, kind: 'tooling', why: 'report sentence (a string), no call' },
  'scripts/salesnav/synthetic-acceptance-mutants.js call:reserveSalesNavQuota': { count: 1, kind: 'tooling', why: 'mutant `from` source text for loop.ts (a string), no call' },
};
/**
 * G NB-1: EVERY call of salesnav_allowance_limits in SQL (a migration or a rollback): `\bsalesnav_allowance_limits\s*\(`
 * anywhere - SELECT ... FROM, PERFORM, an expression, unqualified or with ANY schema qualifier, inside a function body,
 * a DO block or top level. NOT calls (and so not counted): the function's own CREATE [OR REPLACE] FUNCTION
 * definition; DDL that names it (ALTER / DROP / COMMENT ON / GRANT ... ON / REVOKE ... ON FUNCTION); a signature
 * reference `salesnav_allowance_limits(uuid, text)` (to_regprocedure / ::regprocedure / messages); anything inside SQL
 * comments or NEVER-EXECUTED literals (RAISE messages, look-ups, COMMENT ON - sqlCode). A RUNNABLE literal (EXECUTE '...',
 * a pg_cron job, LANGUAGE sql AS '...') keeps its text, so a call written inside it IS counted (G-100 A-1).
 * Each call is attributed to the function whose dollar-quoted body contains it, else '(top level)'.
 */
export function sqlCallsOfLimits(files: ReadonlyArray<readonly [string, string]>): string[] {
  const out: string[] = [];
  for (const [name, raw] of files) {
    // G NB-B1: CODE only - comments and single-quoted literals (RAISE / NOTICE texts, to_regprocedure('...')) blanked by
    // the shared sqlCode (same offsets); dollar-quoted bodies are kept, so calls inside function / DO bodies still count
    const sql = sqlCode(raw);
    const bodies: Array<{ fn: string; start: number; end: number }> = [];
    for (const m of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w."]+)\s*\(/gi)) {
      const as = /\bAS\s+(\$[A-Za-z_]*\$)/g;
      as.lastIndex = m.index!;
      const a = as.exec(sql);
      if (!a) continue;
      const start = a.index + a[0].length;
      const end = sql.indexOf(a[1], start);
      if (end > start) bodies.push({ fn: m[1].toLowerCase(), start, end });
    }
    const perFn = new Map<string, number>();
    // the UNION of the raw and lexed views of runnable literal text (monotone; G-100h B-1 / CT union rule)
    for (const m of sqlCallMatches(raw, /\bsalesnav_allowance_limits\s*\(/gi)) {
      const i = m.index;
      const before = sql.slice(Math.max(0, i - 160), i).replace(/\s+/g, ' ');
      const after = raw.slice(i + m.text.length, i + m.text.length + 40);
      if (/(?:CREATE (?:OR REPLACE )?FUNCTION|ALTER FUNCTION|DROP FUNCTION(?: IF EXISTS)?|COMMENT ON FUNCTION|ON FUNCTION) (?:[\w"]+\.)?$/i.test(before)) continue;
      if (/^\s*uuid\s*,\s*text\s*\)/i.test(after)) continue;   // a signature, not a call
      const body = bodies.find((b) => i >= b.start && i < b.end);
      const owner = body ? body.fn : '(top level)';
      const n = (perFn.get(owner) ?? 0) + 1;
      perFn.set(owner, n);
      out.push(`${name} ${owner} #${n}`);
    }
  }
  return out.sort();
}
/** Every migration / rollback SQL file naming the function (the shared helper's git grep over supabase/migrations/**). */
const migrationFiles = (): Array<[string, string]> =>
  sqlFilesMatching('salesnav_allowance_limits').map((rel) => [path.basename(rel), fs.readFileSync(path.join(ROOT, rel), 'utf8')]);
const SQL_CALLERS_ALLOWED = [
  '20270316000050_salesnav_daily_allowance.sql public.salesnav_allowance_reserve #1',
  '20270316000050_salesnav_daily_allowance.sql public.salesnav_allowance_reserve #2',
  '20270316000050_salesnav_daily_allowance.sql public.salesnav_allowance_status #1',
];

const allowedCounts = () => Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.count]));

describe('salesnav allowance: caller population (option (a) gate)', () => {
  it('coverage floor: the search really covers the repository source (git ls-files, non-test)', () => {
    expect(scannedSourceCount()).toBeGreaterThan(2000);
  });

  it('every caller is classified; nothing new, nothing missing', () => {
    expect(callers()).toEqual(allowedCounts());
  }, 300_000);   // git grep is seconds on a normal disk; minutes on a RAM-starved laptop

  it('nothing calls salesnav_allowance_limits directly from the app (only the two SQL functions do)', () => {
    expect(callers()).toEqual(allowedCounts());   // N-2: the full population first, so a red pin names the file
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

  it('owner §7: every display path applies the currency check BEFORE using the allowance value', () => {
    const src = (rel: string) => codeOf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    // the shared helper: the adapter read precedes the database read, and the value returned is the checked one
    // N-2: the full set of files that call the checked helper FIRST
    expect(filesMatching('allowanceForDisplay ?\\(')).toEqual([
      'backend/apiHandlers/salesNav/allocationRoutes.ts', 'backend/apiHandlers/salesNav/extensionRoutes.ts',
      'backend/services/salesNav/allowanceDisplay.ts',
    ]);
    const d = src('backend/services/salesNav/allowanceDisplay.ts');
    const fn = d.slice(d.indexOf('export async function allowanceForDisplay('));
    expect(fn.indexOf('.readMemberSubscriptionEligibility(')).toBeGreaterThan(-1);
    expect(fn.indexOf('.readMemberSubscriptionEligibility(')).toBeLessThan(fn.indexOf('allowanceStatusToday('));
    expect(fn).toMatch(/return allowanceAfterCurrency\(status, evidence\);/);
    // /status and the allocation view use ONLY the checked helper (pinned first above; no direct allowanceStatusToday)
    expect(src('backend/apiHandlers/salesNav/extensionRoutes.ts')).toMatch(/const allowance = await allowanceForDisplay\(/);
    expect(src('backend/apiHandlers/salesNav/allocationRoutes.ts')).toMatch(/const s = await allowanceForDisplay\(/);
    // the readiness read: the checked value (allowanceAfterCurrency over the adapter answer s) builds the view
    const rr = src('backend/services/salesNav/accountEligibilityRead.ts');
    expect(rr.indexOf('const used = allowanceAfterCurrency(used0, s);')).toBeGreaterThan(-1);
    expect(rr.indexOf('const used = allowanceAfterCurrency(used0, s);')).toBeLessThan(rr.indexOf('dailyLimit: used.memberAllowance'));
    expect(rr).not.toMatch(/dailyLimit: used0\./);
  });

  it('G NB-B1 regression: a RAISE / NOTICE TEXT naming the function is not a call; a real call next to it still is', () => {
    const sql = [
      "DO $limits_pre$ BEGIN",
      "  RAISE EXCEPTION 'TPIG100 preflight: expected exactly one public.salesnav_allowance_limits (20270316000060)';",
      "  RAISE NOTICE 'x: public.salesnav_allowance_limits(uuid, text) unchanged';",
      "END $limits_pre$;",
      "CREATE FUNCTION public.f_real(p uuid, m text) RETURNS int LANGUAGE plpgsql AS $fn$",
      "BEGIN RAISE NOTICE 'calls salesnav_allowance_limits(p, m)'; PERFORM salesnav_allowance_limits(p, m); RETURN 1; END $fn$;",
    ].join('\n');
    expect(sqlCallsOfLimits([['20991231000001_probe.sql', sql]])).toEqual(['20991231000001_probe.sql public.f_real #1']);
  });

  it('SQL population (G NB-1): EVERY call of salesnav_allowance_limits in any migration / rollback is in reserve or status', () => {
    expect(sqlCallsOfLimits(migrationFiles())).toEqual(SQL_CALLERS_ALLOWED);
  });

  it('SQL population FAILING CONTROL: G\'s planted unqualified + PERFORM caller is reported (the old FROM-public pin missed it)', () => {
    const probe = [
      'CREATE OR REPLACE FUNCTION public.g_probe_sql_caller(p_org uuid, p_member text)',
      'RETURNS integer LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $fn$',
      'DECLARE v integer;',
      'BEGIN',
      '  SELECT member_allowance INTO v FROM salesnav_allowance_limits(p_org, p_member);',
      '  PERFORM public.salesnav_allowance_limits(p_org, p_member);',
      '  RETURN v;',
      'END',
      '$fn$;',
      "-- a comment naming salesnav_allowance_limits(p_org, p_member) is not a call",
      "DO $x$ BEGIN PERFORM other_schema.salesnav_allowance_limits(NULL, NULL); END $x$;",
    ].join('\n');
    const found = sqlCallsOfLimits([...migrationFiles(), ['20991231000000_g_probe_sql_caller.sql', probe]]);
    expect(found).toEqual([...SQL_CALLERS_ALLOWED,   // N-2: the full expected population first
      '20991231000000_g_probe_sql_caller.sql (top level) #1',
      '20991231000000_g_probe_sql_caller.sql public.g_probe_sql_caller #1',
      '20991231000000_g_probe_sql_caller.sql public.g_probe_sql_caller #2',
    ].sort());
    expect(found).not.toEqual(SQL_CALLERS_ALLOWED);
    expect(found.filter((x) => !SQL_CALLERS_ALLOWED.includes(x))).toEqual([
      '20991231000000_g_probe_sql_caller.sql (top level) #1',
      '20991231000000_g_probe_sql_caller.sql public.g_probe_sql_caller #1',
      '20991231000000_g_probe_sql_caller.sql public.g_probe_sql_caller #2',
    ]);
    // the pre-fix pin's matcher would have found nothing in the probe
    expect(/FROM public\.salesnav_allowance_limits\(/.test(probe)).toBe(false);
  });

  it('G-100 A-1/A-2 FAILING CONTROL: calls inside runnable literals and after a dollar TEXT / quoted identifier are reported', () => {
    const probe = [
      "COMMENT ON TABLE t IS $c$don't$c$;",
      'SELECT "a--b" FROM t;',
      "DO $d$ BEGIN EXECUTE 'SELECT * FROM public.salesnav_allowance_limits($1,$2)' USING a, b; END $d$;",
      "SELECT cron.schedule('j', '* * * * *', 'SELECT public.salesnav_allowance_limits(a, b)');",
      "CREATE FUNCTION public.g_lit(a uuid) RETURNS int LANGUAGE sql AS 'SELECT 1 FROM salesnav_allowance_limits(a, ''x'')';",
      "DO $r$ BEGIN RAISE NOTICE 'prose: salesnav_allowance_limits(a)'; PERFORM to_regprocedure('public.salesnav_allowance_limits(uuid, text)'); END $r$;",
      // G-100h B-1: a quoted name / a comment before "(" INSIDE runnable text is still a call
      `DO $q$ BEGIN EXECUTE 'SELECT * FROM public."salesnav_allowance_limits"($1,$2)' USING a, b; END $q$;`,
      "SELECT cron.schedule('k', '* * * * *', 'SELECT salesnav_allowance_limits/**/(a, b)');",
    ].join('\n');
    const found = sqlCallsOfLimits([...migrationFiles(), ['20991231000002_g_probe_literals.sql', probe]]);
    const extra = found.filter((x) => !SQL_CALLERS_ALLOWED.includes(x));
    expect(found.filter((x) => SQL_CALLERS_ALLOWED.includes(x))).toEqual(SQL_CALLERS_ALLOWED);   // the real population first
    expect(extra).toEqual([   // EXECUTE (in the DO body: top level), cron, the sql-literal body, the quoted-name EXECUTE,
      '20991231000002_g_probe_literals.sql (top level) #1',   // the commented cron; NOT the RAISE text / look-up
      '20991231000002_g_probe_literals.sql (top level) #2',
      '20991231000002_g_probe_literals.sql (top level) #3',
      '20991231000002_g_probe_literals.sql (top level) #4',
      '20991231000002_g_probe_literals.sql (top level) #5',
    ]);
    expect(() => sqlCallsOfLimits([['20991231000003_g_probe_open.sql', "SELECT 'oops;\nSELECT salesnav_allowance_limits(a);"]])).toThrow(/string literal/);
  });

  it('FAILING CONTROL: a new caller outside the allow-list is reported (fixture file via extraFiles)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-pop-'));
    const fixture = path.join(tmp, 'sneaky.ts');
    try {
      fs.writeFileSync(fixture,
        "import { rpc } from 'x';\nexport const f = () => rpc('salesnav_allowance_limits', {});\n// rpc('salesnav_allowance_reserve') in a comment is ignored\n");
      const found = callers([fixture]);
      const key = `${path.relative(ROOT, fixture).split(path.sep).join('/')} rpc:salesnav_allowance_limits`;
      expect(found).toEqual({ ...allowedCounts(), [key]: 1 });   // N-2: the full population first, naming the planted file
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
