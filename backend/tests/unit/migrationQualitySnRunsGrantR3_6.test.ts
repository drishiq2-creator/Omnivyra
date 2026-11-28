/**
 * Review3 R3-6: since 20270315000020 service_role holds only COLUMN-level UPDATE / INSERT on
 * public.salesnav_extraction_runs (the lease columns excluded). A column a LATER migration adds gets neither, so every
 * application write naming it fails at runtime with 42501. Rule 9 of check-migration-quality.js flags such an
 * ADD COLUMN without a matching GRANT in the same file. Each case names its input; every flag has a passing control.
 */
export {};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { salesNavRunsGrantViolations, SNRUNS_GRANT_FROM } = require('../../../scripts/check-migration-quality.js');

const LATER = '20270401000000';
const rule = (sql: string, version = LATER) => salesNavRunsGrantViolations(sql, version) as Array<{ rule: string; line: number }>;

describe('rule 9: ADD COLUMN on salesnav_extraction_runs needs GRANT UPDATE + INSERT (col) TO service_role', () => {
  it('flags an ADD COLUMN with no grant (both privileges named)', () => {
    const v = rule('ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;');
    expect(v).toHaveLength(1);
    expect(v[0].rule).toMatch(/retry_count/);
    expect(v[0].rule).toMatch(/UPDATE \(retry_count\), INSERT \(retry_count\)/);
  });
  it('CONTROL: the same ADD COLUMN with GRANT UPDATE (col), INSERT (col) ... TO service_role passes', () => {
    expect(rule(`ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;
GRANT UPDATE (retry_count), INSERT (retry_count) ON TABLE public.salesnav_extraction_runs TO service_role;`)).toEqual([]);
  });
  it('flags when only one of the two privileges is granted', () => {
    const v = rule(`ALTER TABLE salesnav_extraction_runs ADD COLUMN note text;
GRANT UPDATE (note) ON public.salesnav_extraction_runs TO service_role;`);
    expect(v).toHaveLength(1);
    expect(v[0].rule).toMatch(/INSERT \(note\)/);
    expect(v[0].rule).not.toMatch(/UPDATE \(note\)/);
  });
  it('flags every column of a multi-ADD statement that lacks a grant; a grant to another role does not count', () => {
    const v = rule(`ALTER TABLE public.salesnav_extraction_runs ADD COLUMN a int, ADD COLUMN IF NOT EXISTS b int;
GRANT UPDATE (a), INSERT (a) ON TABLE public.salesnav_extraction_runs TO service_role;
GRANT UPDATE (b), INSERT (b) ON TABLE public.salesnav_extraction_runs TO authenticated;`);
    expect(v.map((x) => x.rule.match(/salesnav_extraction_runs\.(\w+)/)![1])).toEqual(['b']);
  });
  it('ADD CONSTRAINT is not a column; another table is out of scope', () => {
    expect(rule(`ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT x CHECK (true);
ALTER TABLE public.salesnav_extraction_runs_archive ADD COLUMN z int;
ALTER TABLE public.other ADD COLUMN y int;`)).toEqual([]);
  });
  it('an annotated exemption passes; a comment or a FUNCTION body never triggers', () => {
    expect(rule(`-- snruns-grant-ok: written only by a SECURITY DEFINER function
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_note text;`)).toEqual([]);
    expect(rule(`-- ALTER TABLE public.salesnav_extraction_runs ADD COLUMN c int;
CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $x$ BEGIN EXECUTE 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN d int'; END $x$;`)).toEqual([]);
  });
  it('only migrations AFTER 20270315000020 (the column-grant migration itself adds the lease columns ungranted by design)', () => {
    const sql = 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_owner text NULL;';
    expect(SNRUNS_GRANT_FROM).toBe('20270315000020');
    expect(rule(sql, SNRUNS_GRANT_FROM)).toEqual([]);
    expect(rule(sql, '20270217000073')).toEqual([]);
    expect(rule(sql, '20270315000021')).toHaveLength(1);
  });
});

describe('review4 F-7: rule 9 also catches table-level grants, DO/EXECUTE DDL, and no ALTER COLUMN ... ADD GENERATED', () => {
  it.each([
    'GRANT UPDATE ON TABLE public.salesnav_extraction_runs TO service_role;',
    'GRANT INSERT ON salesnav_extraction_runs TO service_role;',
    'GRANT SELECT, UPDATE ON public.salesnav_extraction_runs TO authenticated, service_role;',
    'GRANT ALL ON TABLE public.salesnav_extraction_runs TO service_role;',
    'GRANT ALL PRIVILEGES ON public.salesnav_extraction_runs TO "service_role";',
    'GRANT UPDATE ON ALL TABLES IN SCHEMA public TO service_role;',
  ])('flags a table-level grant that re-opens the lease columns: %s', (sql) => {
    const v = rule(sql);
    expect(v).toHaveLength(1);
    expect(v[0].rule).toMatch(/TABLE-level GRANT/);
  });
  it.each([
    'GRANT UPDATE (note), INSERT (note) ON TABLE public.salesnav_extraction_runs TO service_role;',
    'GRANT SELECT ON public.salesnav_extraction_runs TO service_role;',
    'GRANT UPDATE ON public.salesnav_extraction_runs TO authenticated;',
    'GRANT UPDATE ON public.other_table TO service_role;',
    'GRANT UPDATE ON ALL TABLES IN SCHEMA private TO service_role;',
    '-- GRANT UPDATE ON public.salesnav_extraction_runs TO service_role;',
  ])('CONTROL: not a table-level UPDATE/INSERT/ALL to service_role on this table: %s', (sql) => {
    expect(rule(`ALTER TABLE public.salesnav_extraction_runs ADD COLUMN note text;\n${sql}\nGRANT UPDATE (note), INSERT (note) ON TABLE public.salesnav_extraction_runs TO service_role;`)).toEqual([]);
  });
  it('a table-level grant is not flagged before / at 20270315000020', () => {
    expect(rule('GRANT UPDATE ON public.salesnav_extraction_runs TO service_role;', SNRUNS_GRANT_FROM)).toEqual([]);
  });
  it('flags ADD COLUMN inside DO $$ ... EXECUTE \'...\' $$ (and EXECUTE format(...)), on the EXECUTE line', () => {
    const v = rule(`SELECT 1;
DO $$ BEGIN
  EXECUTE 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN d int';
  EXECUTE format('ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS e text DEFAULT %L', 'x');
END $$;`);
    expect(v.map((x) => [x.line, x.rule.match(/salesnav_extraction_runs\.(\w+)/)![1]])).toEqual([[3, 'd'], [4, 'e']]);
  });
  it('flags a static ADD COLUMN inside a DO block; a table-level GRANT inside EXECUTE too', () => {
    expect(rule(`DO $d$ BEGIN ALTER TABLE public.salesnav_extraction_runs ADD COLUMN f int; END $d$;`)).toHaveLength(1);
    const v = rule(`DO $$ BEGIN EXECUTE 'GRANT UPDATE ON public.salesnav_extraction_runs TO service_role'; END $$;`);
    expect(v).toHaveLength(1);
    expect(v[0].rule).toMatch(/TABLE-level GRANT/);
  });
  it('CONTROL: a DO-block ADD COLUMN with its column grant (also via EXECUTE) passes; a RAISE literal never triggers', () => {
    expect(rule(`DO $$ BEGIN
  EXECUTE 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN d int';
  EXECUTE 'GRANT UPDATE (d), INSERT (d) ON TABLE public.salesnav_extraction_runs TO service_role';
  RAISE NOTICE 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN zz int';
END $$;`)).toEqual([]);
  });
  it('does not false-positive on ALTER COLUMN x ADD GENERATED ... (nor ALTER x ADD GENERATED)', () => {
    expect(rule('ALTER TABLE public.salesnav_extraction_runs ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY;')).toEqual([]);
    expect(rule('ALTER TABLE public.salesnav_extraction_runs ALTER seq ADD GENERATED BY DEFAULT AS IDENTITY;')).toEqual([]);
  });
  it('CONTROL: a real ADD COLUMN next to an ALTER COLUMN ... ADD GENERATED is still flagged; numeric(10,2) does not split', () => {
    const v = rule('ALTER TABLE public.salesnav_extraction_runs ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY, ADD COLUMN amount numeric(10,2) DEFAULT 0;');
    expect(v.map((x) => x.rule.match(/salesnav_extraction_runs\.(\w+)/)![1])).toEqual(['amount']);
  });
});
