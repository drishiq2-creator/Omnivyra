/**
 * CSV import GA (Agent B, 2026-12-07) - an in-memory PostgREST-like store for the GA entitlement, the acceptance
 * matrix and the idempotency tests. Implements ONLY the shapes those modules use: select / eq / is / lt / order /
 * limit, maybeSingle / single, awaited list reads, insert (with the UNIQUE keys declared below -> 23505) and update.
 * Every answer is { data, error, status } so "a null error is not an answer" guards are exercised:
 *   - `failTable`  -> that table answers { error, status: 500 };
 *   - `blankTable` -> that table answers { data: null, error: null, status: 204 } (postgrest-js's blank 404).
 */
import { randomUUID } from 'crypto';

export type Row = Record<string, unknown>;

const UNIQUE: Record<string, string[]> = {
  api_idempotency_keys: ['scope', 'caller_id', 'idempotency_key'],
  feature_flags: ['organization_id', 'flag_key'],
  organization_plan_assignments: ['organization_id'],
};

export class CsvGaFakeDb {
  tables: Record<string, Row[]> = {};
  failTable: string | null = null;
  blankTable: string | null = null;
  reads: Array<{ table: string; filters: Array<[string, string, unknown]> }> = [];
  writes: Array<{ table: string; op: 'insert' | 'update'; payload: Row | null }> = [];

  rows(name: string): Row[] {
    return (this.tables[name] ??= []);
  }

  table(name: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this;
    const filters: Array<[string, string, unknown]> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | null = null;
    let returning = false;
    let limit = Infinity;
    const match = (r: Row) => filters.every(([kind, col, v]) => {
      if (kind === 'eq') return r[col] === v;
      if (kind === 'is') return (r[col] ?? null) === v;
      if (kind === 'lt') return String(r[col] ?? '') < String(v);
      return true;
    });
    const run = (): { data: unknown; error: unknown; status: number } => {
      if (op === 'select') db.reads.push({ table: name, filters: [...filters] });
      else db.writes.push({ table: name, op, payload });
      if (db.failTable === name) return { data: null, error: { message: 'boom' }, status: 500 };
      if (db.blankTable === name) return { data: null, error: null, status: 204 };
      const t = db.rows(name);
      if (op === 'insert') {
        const row: Row = { id: randomUUID(), ...payload };
        const keys = UNIQUE[name];
        if (keys && t.some((x) => keys.every((k) => x[k] === row[k]))) {
          return { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 };
        }
        t.push(row);
        return { data: returning ? [{ ...row }] : null, error: null, status: 201 };
      }
      if (op === 'update') {
        const hit = t.filter(match);
        for (const r of hit) Object.assign(r, payload);
        return { data: returning ? hit.map((r) => ({ ...r })) : null, error: null, status: 200 };
      }
      const rows = t.filter(match).map((r) => ({ ...r }));
      return { data: limit === Infinity ? rows : rows.slice(0, limit), error: null, status: 200 };
    };
    const one = (strict: boolean) => {
      const r = run();
      if (r.error || r.status === 204) return r;
      const list = (r.data as Row[] | null) ?? [];
      if (list.length > 1) return { data: null, error: { message: 'multiple rows' }, status: 406 };
      if (list.length === 0 && strict) return { data: null, error: { message: 'no rows' }, status: 406 };
      return { data: list[0] ?? null, error: null, status: 200 };
    };
    const b: Record<string, unknown> = {
      select: () => { returning = true; return b; },
      insert: (p: Row) => { op = 'insert'; payload = p; return b; },
      update: (p: Row) => { op = 'update'; payload = p; return b; },
      eq: (c: string, v: unknown) => { filters.push(['eq', c, v]); return b; },
      is: (c: string, v: unknown) => { filters.push(['is', c, v]); return b; },
      lt: (c: string, v: unknown) => { filters.push(['lt', c, v]); return b; },
      order: () => b,
      limit: (n: number) => { limit = n; return b; },
      maybeSingle: async () => one(false),
      single: async () => one(true),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return b;
  }
}
