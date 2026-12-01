/**
 * Filter-APPLYING PostgREST doubles for the Control Tower tests (Agent E, 2026-11-28): every eq / is / gte / limit is
 * applied to the rows, so a query that forgets its tenant filter (or filters the wrong column) returns the WRONG rows
 * and the test sees it. Used for extension_sessions (heartbeat + presence) and rpa_sessions (session eligibility).
 */
export type Row = Record<string, any>;

export interface RowsTableOptions {
  /** Every operation on this table answers an error (a read failure is never "no rows"). */
  readonly fail?: boolean;
  /** Columns the table does NOT have (PostgREST answers PGRST204 / 42703 when one is selected, filtered or written). */
  readonly missingColumns?: readonly string[];
}

export function rowsTable(rows: Row[], opts: RowsTableOptions = {}) {
  const calls: Array<{ op: string; payload?: Row; filters: string[] }> = [];
  const table = (_name: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const names: string[] = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | null = null;
    let cols: string[] = [];
    let limitN = Infinity;
    const missing = (c: string) => (opts.missingColumns ?? []).includes(c);
    let badColumn = false;
    const b: any = {
      select: (c?: string) => { if (op === 'select') cols = String(c ?? '*').split(',').map((x) => x.trim()); if (cols.some(missing)) badColumn = true; return b; },
      insert: (row: Row) => { op = 'insert'; payload = row; if (Object.keys(row).some(missing)) badColumn = true; return b; },
      update: (patch: Row) => { op = 'update'; payload = patch; if (Object.keys(patch).some(missing)) badColumn = true; return b; },
      eq: (c: string, v: unknown) => { if (missing(c)) badColumn = true; names.push(`eq:${c}`); filters.push((r) => r[c] === v); return b; },
      is: (c: string, v: unknown) => { if (missing(c)) badColumn = true; names.push(`is:${c}`); filters.push((r) => (r[c] ?? null) === v); return b; },
      gte: (c: string, v: string) => { names.push(`gte:${c}`); filters.push((r) => r[c] != null && String(r[c]) >= v); return b; },
      // Agent D (2026-11-29, additive): lt and PostgREST or() over `col.is.null` / `col.(lt|lte|gt|gte|eq).value` terms
      // (the coalesced heartbeat's due-condition). An unsupported term throws - never a silent pass.
      lt: (c: string, v: string) => { names.push(`lt:${c}`); filters.push((r) => r[c] != null && String(r[c]) < v); return b; },
      or: (expr: string) => {
        names.push('or');
        const terms = String(expr).split(/,(?=[a-z_]+\.(?:is|eq|lt|lte|gt|gte)\.)/).map((t) => {
          const m = /^([a-z_]+)\.(is|eq|lt|lte|gt|gte)\.(.*)$/.exec(t);
          if (!m || (m[2] === 'is' && m[3] !== 'null')) throw new Error(`rowsTable: or term ${t} unsupported`);
          const [, c, op, v] = m;
          return (r: Row) => {
            const x = r[c];
            if (op === 'is') return x === null || x === undefined;
            if (x === null || x === undefined) return false;
            const a = String(x);
            return op === 'eq' ? a === v : op === 'lt' ? a < v : op === 'lte' ? a <= v : op === 'gt' ? a > v : a >= v;
          };
        });
        filters.push((r) => terms.some((f) => f(r)));
        return b;
      },
      order: () => b,
      limit: (n: number) => { limitN = n; return b; },
      maybeSingle: async () => {
        const r = run();
        if (r.error) return r;
        const d = Array.isArray(r.data) ? r.data : [];
        if (d.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
        return { data: d[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, ko),
    };
    const run = (): { data: unknown; error: unknown } => {
      calls.push({ op, ...(payload ? { payload: { ...payload } } : {}), filters: [...names] });
      if (opts.fail) return { data: null, error: { message: 'down' } };
      if (badColumn) return { data: null, error: { code: 'PGRST204', message: 'column not found' } };
      if (op === 'insert') { rows.push({ ...payload }); return { data: null, error: null }; }
      const match = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        for (const r of match.slice(0, limitN)) Object.assign(r, payload);
        return { data: match.slice(0, limitN).map((r) => ({ id: r.id ?? null })), error: null };
      }
      const pick = (r: Row) => (cols.includes('*') ? { ...r } : Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
      return { data: match.slice(0, limitN).map(pick), error: null };
    };
    return b;
  };
  return { rows, table, calls };
}
