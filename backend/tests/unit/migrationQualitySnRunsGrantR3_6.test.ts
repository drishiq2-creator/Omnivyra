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
  it('an annotated exemption passes; a comment or a dollar body never triggers', () => {
    expect(rule(`-- snruns-grant-ok: written only by a SECURITY DEFINER function
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_note text;`)).toEqual([]);
    expect(rule(`-- ALTER TABLE public.salesnav_extraction_runs ADD COLUMN c int;
DO $x$ BEGIN EXECUTE 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN d int'; END $x$;`)).toEqual([]);
  });
  it('only migrations AFTER 20270315000020 (the column-grant migration itself adds the lease columns ungranted by design)', () => {
    const sql = 'ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_owner text NULL;';
    expect(SNRUNS_GRANT_FROM).toBe('20270315000020');
    expect(rule(sql, SNRUNS_GRANT_FROM)).toEqual([]);
    expect(rule(sql, '20270217000073')).toEqual([]);
    expect(rule(sql, '20270315000021')).toHaveLength(1);
  });
});
