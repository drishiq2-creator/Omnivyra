/**
 * The shared population scanner (backend/tests/helpers/sourcePopulation.ts): which paths count as test code, and that
 * the real git grep paths (source and migration SQL) see planted UNTRACKED files. G-080D N-3.
 * One full-repo git grep (a unique token) + one migrations-only git grep; the planted files are removed in a finally.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filesMatching, isTestPath, repoRoot, sqlCallMatches, sqlCode, sqlFilesMatching, SqlLexError } from '../helpers/sourcePopulation';

const ROOT = repoRoot();

describe('sourcePopulation.sqlCode: comments and never-executed literals blanked, runnable literals and dollar-quoted bodies kept', () => {
  const CALL = /\bsalesnav_allowance_limits\s*\(/g;
  const calls = (sql: string) => sqlCallMatches(sql, CALL).length;
  const rawCalls = (sql: string) => (sqlCode(sql).match(CALL) ?? []).length;

  it('a RAISE text naming the function (G NB-B1 regression) is not code', () => {
    const sql = "DO $p$ BEGIN RAISE EXCEPTION 'TPIG100 preflight: expected exactly one public.salesnav_allowance_limits (20270316000060)'; END $p$;";
    expect(calls(sql)).toBe(0);
    // control: the same text OUTSIDE a literal is code
    expect(calls(sql.replace(/'/g, ' '))).toBe(1);
  });
  it('line and block comments naming it are not code (nested block comments too)', () => {
    expect(calls('-- calls salesnav_allowance_limits(a, b)\nSELECT 1;')).toBe(0);
    expect(calls('/* salesnav_allowance_limits(a, b) /* nested salesnav_allowance_limits(x) */ still salesnav_allowance_limits(y) */ SELECT 1;')).toBe(0);
  });
  it('a REAL call inside a $$ / $tag$ function body is kept (bodies are never stripped)', () => {
    expect(calls('CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN PERFORM salesnav_allowance_limits(a, b); RETURN 1; END $$;')).toBe(1);
    expect(calls("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $fn$ BEGIN SELECT x INTO y FROM public.salesnav_allowance_limits(a, b); RAISE NOTICE 'not salesnav_allowance_limits(a)'; RETURN 1; END $fn$;")).toBe(1);
  });
  it("'' and E'' escapes: the literal ends where SQL says it ends", () => {
    // RAISE-message literals (blanked) so the count shows exactly where each literal ends
    expect(calls("DO $$ BEGIN RAISE NOTICE 'it''s salesnav_allowance_limits(x)'; PERFORM salesnav_allowance_limits(a, b); END $$;")).toBe(1);
    expect(calls("DO $$ BEGIN RAISE NOTICE E'a \\' salesnav_allowance_limits(x)'; PERFORM salesnav_allowance_limits(a, b); END $$;")).toBe(1);
    expect(calls("SELECT E'a \\\\', salesnav_allowance_limits(a, b);")).toBe(1);             // E'a \\' ends after the escaped backslash
    expect(calls("SELECT 'a \\', salesnav_allowance_limits(a, b);")).toBe(1);               // a plain '' literal: a backslash is just a char
  });
  it('G-100 A-1: a literal that can EXECUTE keeps its text (EXECUTE, pg_cron job, LANGUAGE sql body, any other literal)', () => {
    expect(calls("DO $$ BEGIN EXECUTE 'SELECT * FROM public.salesnav_allowance_limits($1,$2)' USING a, b; END $$;")).toBe(1);
    expect(calls("SELECT cron.schedule('j', '* * * * *', 'SELECT public.salesnav_allowance_limits(a, b)');")).toBe(1);
    expect(calls("CREATE FUNCTION f(a uuid) RETURNS int LANGUAGE sql AS 'SELECT 1 FROM salesnav_allowance_limits(a, ''x'')';")).toBe(1);
    expect(calls("SELECT 'it''s salesnav_allowance_limits(x)';")).toBe(1);                   // fail-closed: plain prose literal reads as code
    expect(calls("DO $$ BEGIN RAISE NOTICE '%', 'salesnav_allowance_limits(a)'; END $$;")).toBe(1);   // only the message is exempt
  });
  it('G-100h B-1: a runnable literal\'s text is LEXED - a quoted name or a comment before "(" inside it is still a call', () => {
    expect(calls(`DO $$ BEGIN EXECUTE 'SELECT * FROM public."salesnav_allowance_limits"($1,$2)' USING a,b; END $$;`)).toBe(1);
    expect(calls(`SELECT cron.schedule('j','* * * * *','SELECT public."salesnav_allowance_limits"(a,b)');`)).toBe(1);
    expect(calls(`CREATE FUNCTION f(a uuid, b text) RETURNS int LANGUAGE sql AS 'SELECT 1 FROM public."salesnav_allowance_limits"(a,b)';`)).toBe(1);
    expect(calls("DO $$ BEGIN EXECUTE 'SELECT * FROM salesnav_allowance_limits/**/($1,$2)' USING a,b; END $$;")).toBe(1);
    // escapes inside the runnable text: '' and E'\'' are one quote, so the inner literal ends where SQL says
    expect(calls("DO $$ BEGIN EXECUTE 'SELECT ''x'', \"salesnav_allowance_limits\"(a,b)'; END $$;")).toBe(1);
    expect(calls("DO $$ BEGIN EXECUTE E'SELECT \\'x\\', salesnav_allowance_limits/* c */(a,b)'; END $$;")).toBe(1);
    // union rule: an inner RAISE text in runnable text is in the RAW view, so it over-counts (the accepted, safe side)
    expect(calls("DO $$ BEGIN EXECUTE 'DO $i$ BEGIN RAISE NOTICE ''salesnav_allowance_limits(a)''; END $i$'; END $$;")).toBe(1);
    // text that does not lex as SQL is kept raw (fail-closed)
    expect(calls("SELECT 'it''s \"open salesnav_allowance_limits(a)';")).toBe(1);
  });
  // G-100h2 regressions of the lexed view (each counted 1 on the raw view, 0 on 5a5bbe9c4): E'' escapes that are REAL
  // characters at runtime (\n, \r\n, \x27, \047, ') and quote pairing across fragments / depths.
  const G100H2_REGRESSIONS: readonly string[] = [
    "SELECT cron.schedule('j','0 * * * *', E'-- hourly\\nSELECT salesnav_allowance_limits(a, b)');",
    "DO $$ BEGIN EXECUTE E'SELECT 1; -- x\\r\\nSELECT salesnav_allowance_limits(a,b)'; END $$;",
    "DO $$ BEGIN EXECUTE E'SELECT \\x27--\\x27, salesnav_allowance_limits(a,b)'; END $$;",
    "DO $$ BEGIN EXECUTE E'SELECT \\047--\\047, salesnav_allowance_limits(a,b)'; END $$;",
    "DO $$ BEGIN EXECUTE E'SELECT \\u0027--\\u0027, salesnav_allowance_limits(a,b)'; END $$;",
    "DO $$ BEGIN EXECUTE 'SELECT ''' || '--'', salesnav_allowance_limits(a,b)'; END $$;",
    "DO $$ BEGIN EXECUTE 'DO $i$ BEGIN PERFORM E''a\\'''', ''--''; PERFORM salesnav_allowance_limits(a,b); END $i$'; END $$;",
  ];
  it('G-100h2: runtime-real E\'\' escapes and fragment quote pairing never hide a call (union with the raw view)', () => {
    expect(G100H2_REGRESSIONS.map(calls)).toEqual(G100H2_REGRESSIONS.map(() => 1));
  });
  // G-100h3: a runnable fragment that stops lexing part-way (dynamic SQL split by ||, a continuation) must keep what lexed
  const G100H3_FRAGMENTS: readonly string[] = [
    `DO $$ BEGIN EXECUTE 'SELECT * FROM "salesnav_allowance_limits"(''' || a || ''', ''' || b || ''')'; END $$;`,      // N1
    "DO $$ BEGIN EXECUTE 'SELECT * FROM salesnav_allowance_limits/**/(''' || a || ''')'; END $$;",                     // N2
    `DO $$ BEGIN EXECUTE 'DO $i$ BEGIN PERFORM "salesnav_allowance_limits"(a,b); ' || 'END $i$'; END $$;`,             // N3
    `DO $$ BEGIN EXECUTE 'DO $i$ BEGIN RAISE NOTICE ''%'', '\n'"salesnav_allowance_limits"(a,b); END $i$'; END $$;`,   // N4
  ];
  it('G-100h3: a quoted name / comment before "(" in a fragment that stops lexing part-way is still a call (N1-N4)', () => {
    expect(G100H3_FRAGMENTS.map(calls)).toEqual([1, 1, 1, 1]);
    // the top level still THROWS on an unclosed dollar quote (A-2); only a runnable FRAGMENT lexes to its end
    expect(() => sqlCode('DO $i$ BEGIN PERFORM salesnav_allowance_limits(a, b);')).toThrow(SqlLexError);
  });
  it('NB-1: a reused global regex (non-zero lastIndex) never drops a match', () => {
    const re = /\bsalesnav_allowance_limits\s*\(/g;
    const sql = 'SELECT salesnav_allowance_limits(a, b); SELECT salesnav_allowance_limits(c, d);';
    re.exec(sql);                                    // the caller already used it: lastIndex > 0
    expect(re.lastIndex).toBeGreaterThan(0);
    expect(sqlCallMatches(sql, re)).toHaveLength(2);
    expect(sqlCallMatches(sql, re)).toHaveLength(2);   // and again
  });
  it('union rule is MONOTONE: on every probe, sqlCallMatches finds at least what the raw view finds', () => {
    const corpus = [
      ...G100H2_REGRESSIONS,
      ...G100H3_FRAGMENTS,
      `DO $$ BEGIN EXECUTE 'SELECT * FROM public."salesnav_allowance_limits"($1,$2)' USING a,b; END $$;`,
      "DO $$ BEGIN EXECUTE 'SELECT * FROM salesnav_allowance_limits/**/($1,$2)' USING a,b; END $$;",
      "DO $$ BEGIN EXECUTE 'SELECT 1 -- salesnav_allowance_limits(a,b)'; END $$;",
      "DO $$ BEGIN EXECUTE 'SELECT 1 /* salesnav_allowance_limits(a,b) */'; END $$;",
      "DO $$ BEGIN EXECUTE E'SELECT\\tsalesnav_allowance_limits(a,b)'; END $$;",
      "SELECT 'a', salesnav_allowance_limits(a,b), 'b';",
      "DO $$ BEGIN RAISE NOTICE 'salesnav_allowance_limits(a)'; END $$;",
    ];
    for (const sql of corpus) expect({ sql, n: calls(sql) >= rawCalls(sql) }).toEqual({ sql, n: true });
    // and on every real migration / rollback
    for (const rel of sqlFilesMatching('salesnav_allowance_limits')) {
      const sql = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect({ rel, n: calls(sql) >= rawCalls(sql) }).toEqual({ rel, n: true });
    }
    expect(() => sqlCallMatches('SELECT 1', /x/)).toThrow(/global/);
  });
  it('G-100 A-1: ONLY never-executed literals are blanked (RAISE message / USING, to_regprocedure, ::regprocedure, signature, COMMENT ON)', () => {
    expect(calls("DO $$ BEGIN RAISE EXCEPTION USING MESSAGE = 'salesnav_allowance_limits(a)'; END $$;")).toBe(0);
    expect(calls("SELECT to_regprocedure('public.salesnav_allowance_limits(uuid, text)');")).toBe(0);
    expect(calls("SELECT 'public.salesnav_allowance_limits(uuid, text)'::regprocedure;")).toBe(0);
    expect(calls("FOREACH f IN ARRAY ARRAY['public.salesnav_allowance_limits(uuid, text)'] LOOP")).toBe(0);
    expect(calls("COMMENT ON FUNCTION g() IS 'wraps salesnav_allowance_limits(a, b)';")).toBe(0);
    // control: a signature-shaped literal with VALUES (not type names) is runnable text, so it counts
    expect(calls("SELECT 'salesnav_allowance_limits(a, b)';")).toBe(1);
  });
  it('G-100 A-2: an unterminated literal / quoted identifier / block comment / dollar quote THROWS (never blanks to EOF)', () => {
    expect(() => sqlCode("SELECT 'oops;\nSELECT salesnav_allowance_limits(a);")).toThrow(SqlLexError);
    expect(() => sqlCode('/* oops\nSELECT salesnav_allowance_limits(a);')).toThrow(SqlLexError);
    expect(() => sqlCode('SELECT "oops;\nSELECT salesnav_allowance_limits(a);')).toThrow(SqlLexError);
    expect(() => sqlCode('DO $x$ BEGIN PERFORM salesnav_allowance_limits(a);')).toThrow(/dollar quote \$x\$ opened at line 1/);
    expect(() => sqlCode("SELECT 1;\n\nSELECT 'x")).toThrow(/string literal opened at line 3/);
  });
  it('G-100 A-2: "..." identifiers and dollar-quoted TEXT are lexed, so a later call is still seen', () => {
    expect(calls('SELECT "a--b", salesnav_allowance_limits(a);')).toBe(1);
    expect(calls('SELECT "it\'s" FROM t; SELECT salesnav_allowance_limits(a);')).toBe(1);
    expect(calls('SELECT * FROM public."salesnav_allowance_limits"(a, b);')).toBe(1);      // a quoted name is still the call
    expect(calls("COMMENT ON TABLE t IS $c$don't$c$;\nSELECT salesnav_allowance_limits(a);")).toBe(1);
    expect(calls("CREATE FUNCTION f() RETURNS int AS $fn$ BEGIN EXECUTE format($q$SELECT 'x' -- it's$q$); PERFORM salesnav_allowance_limits(a); RETURN 1; END $fn$;")).toBe(1);
    // a dollar-quoted TEXT that does not lex as code is kept raw (fail-closed): a name in it counts
    expect(calls("SELECT $t$it's salesnav_allowance_limits(a)$t$;")).toBe(1);
  });
  it('every real migration / rollback lexes (no SqlLexError on the corpus)', () => {
    const files = sqlFilesMatching('.');
    expect(files.length).toBeGreaterThan(500);
    const threw = files.filter((rel) => { try { sqlCode(fs.readFileSync(path.join(ROOT, rel), 'utf8')); return false; } catch { return true; } });
    expect(threw).toEqual([]);
  });
  it('positions are preserved: same length, newlines kept, code characters unchanged', () => {
    const sql = "SELECT 1; -- note\n/* c\n c */ SELECT 'a''b\nc', E'x\\'y';\nPERFORM f($$ 'q' $$);";
    const out = sqlCode(sql);
    expect(out).toHaveLength(sql.length);
    expect(out.split('\n').map((l) => l.length)).toEqual(sql.split('\n').map((l) => l.length));
    expect(out.indexOf('PERFORM f($$')).toBe(sql.indexOf('PERFORM f($$'));
    expect(out.startsWith('SELECT 1;')).toBe(true);
    expect(out).not.toContain('note');
    expect(out).not.toContain("'a''b");   // the quote characters are blanked (the text of a runnable literal is kept)
  });
});

describe('sourcePopulation.isTestPath', () => {
  test.each([
    'backend/tests/unit/a.test.ts',
    'backend/tests/helpers/x.ts',
    'backend/tests/realschema/y.ts',
    'components/__tests__/Picker.tsx',
    'lib/deep/__tests__/x.js',
    '__mocks__/fs.js',
    'backend/__mocks__/db.ts',
    'pages/api/foo.test.ts',
    'lib/x.spec.tsx',
    'scripts/run.test.mjs',
    'scripts/run.spec.cjs',
  ])('test code: %s', (p) => {
    expect(isTestPath(p)).toBe(true);
  });

  test.each([
    'features/tests-export/foo.ts',
    'features/tests/foo.ts',
    'scripts/tests/run.ts',
    'tests/e2e/flow.ts',
    'lib/test/helpers.ts',
    'backend/testsuite/x.ts',
    'pages/api/testing.ts',
    'backend/services/test.ts',
    'lib/contest.spec-ish.ts',
  ])('production code (scanned): %s', (p) => {
    expect(isTestPath(p)).toBe(false);
  });
});

describe('sourcePopulation git grep paths see planted untracked files', () => {
  // assembled at run time so this test file itself never contains the token (includeTests would otherwise find it)
  const TOKEN = ['sn_pop_helper', 'probe_token', '7f3a'].join('_');
  const plants: Array<[string, string]> = [
    ['features/tests-export/__sn_pop_helper__/foo.ts', `export const x = '${TOKEN}';\n`],   // production: scanned
    ['backend/tests/__sn_pop_helper__/fixture.ts', `export const y = '${TOKEN}';\n`],        // test root: excluded
    ['scripts/tests/__sn_pop_helper__/run.mjs', `export const z = '${TOKEN}';\n`],           // a dir named tests: scanned
  ];
  const sqlPlant = 'supabase/migrations/__sn_pop_helper__/9999_probe.sql';
  const cleanup: string[] = [];

  beforeAll(() => {
    for (const [rel, text] of plants) {
      const abs = path.join(ROOT, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    }
    fs.mkdirSync(path.dirname(path.join(ROOT, sqlPlant)), { recursive: true });
    fs.writeFileSync(path.join(ROOT, sqlPlant), `SELECT 1; -- ${TOKEN}\n`);
    for (const top of ['features/tests-export', 'backend/tests', 'scripts/tests', 'supabase/migrations']) {
      cleanup.push(path.join(ROOT, top, '__sn_pop_helper__'));
    }
  });

  afterAll(() => {
    for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
    for (const parent of ['features/tests-export', 'scripts/tests']) {
      const abs = path.join(ROOT, parent);
      try {
        if (fs.existsSync(abs) && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      } catch {
        /* best effort */
      }
    }
    for (const d of cleanup) expect(fs.existsSync(d)).toBe(false);
  });

  test('filesMatching: a dir merely named tests / tests-export is scanned; backend/tests is excluded (included with includeTests)', () => {
    expect(filesMatching(TOKEN)).toEqual([plants[0][0], plants[2][0]].sort());
    expect(filesMatching(TOKEN, { includeTests: true })).toEqual(plants.map(([rel]) => rel).sort());
  });

  test('sqlFilesMatching: an untracked migration .sql is seen; source files are not in its scope', () => {
    expect(sqlFilesMatching(TOKEN)).toEqual([sqlPlant]);
  });

  test('sqlFilesMatching extraFiles: a fixture outside the repo is the failing-control hook', () => {
    const abs = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sn-pop-sql-')), 'caller.sql');
    fs.writeFileSync(abs, `SELECT 2; -- ${TOKEN}\n`);
    try {
      expect(sqlFilesMatching(TOKEN, { extraFiles: [abs] })).toEqual(
        [sqlPlant, path.relative(ROOT, abs).replace(/\\/g, '/')].sort());
    } finally {
      fs.rmSync(path.dirname(abs), { recursive: true, force: true });
    }
  });
});
