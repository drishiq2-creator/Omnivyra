/**
 * The shared population scanner (backend/tests/helpers/sourcePopulation.ts): which paths count as test code, and that
 * the real git grep paths (source and migration SQL) see planted UNTRACKED files. G-080D N-3.
 * One full-repo git grep (a unique token) + one migrations-only git grep; the planted files are removed in a finally.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filesMatching, isTestPath, repoRoot, sqlCode, sqlFilesMatching } from '../helpers/sourcePopulation';

const ROOT = repoRoot();

describe('sourcePopulation.sqlCode: comments and single-quoted literals blanked, dollar-quoted bodies kept', () => {
  const CALL = /\bsalesnav_allowance_limits\s*\(/g;
  const calls = (sql: string) => (sqlCode(sql).match(CALL) ?? []).length;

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
    expect(calls("SELECT 'it''s salesnav_allowance_limits(x)' , salesnav_allowance_limits(a, b);")).toBe(1);
    expect(calls("SELECT E'a \\' salesnav_allowance_limits(x)', salesnav_allowance_limits(a, b);")).toBe(1);
    expect(calls("SELECT E'a \\\\', salesnav_allowance_limits(a, b);")).toBe(1);             // E'a \\' ends after the escaped backslash
    expect(calls("SELECT 'a \\', salesnav_allowance_limits(a, b);")).toBe(1);               // a plain '' literal: a backslash is just a char
    expect(calls("SELECT name'x salesnav_allowance_limits(a)'")).toBe(0);                    // e.g. a typed literal: still a literal
  });
  it('positions are preserved: same length, newlines kept, code characters unchanged', () => {
    const sql = "SELECT 1; -- note\n/* c\n c */ SELECT 'a''b\nc', E'x\\'y';\nPERFORM f($$ 'q' $$);";
    const out = sqlCode(sql);
    expect(out).toHaveLength(sql.length);
    expect(out.split('\n').map((l) => l.length)).toEqual(sql.split('\n').map((l) => l.length));
    expect(out.indexOf('PERFORM f($$')).toBe(sql.indexOf('PERFORM f($$'));
    expect(out.startsWith('SELECT 1;')).toBe(true);
    expect(out).not.toContain('note');
    expect(out).not.toContain("'a''b");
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
