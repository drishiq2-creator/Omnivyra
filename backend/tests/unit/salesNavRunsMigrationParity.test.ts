/**
 * PARITY (Workstream D): 20270315000020 re-creates 073's NAMED status/code CHECK (DROP/ADD) with ONE added resumable
 * status, paused_engine_unavailable. The EFFECTIVE CHECK (020's) must be EXACTLY the contract's closed sets; 073's
 * own text must be exactly that minus the one widened pair (073 may be applied: it is never edited); and the 020
 * rollback must restore 073's pairs, closed_at set and open-run index exactly.
 *
 * Originally: migration 20270217000073's (status, code) CHECK must be EXACTLY the contract's closed sets
 * (SALESNAV_STATUS_CODES + SALESNAV_PAUSE_CODES, plus the two open statuses with no code). A status or code added on
 * one side only fails here, before a route can write a pair the database refuses (or the database admits one the
 * contract forbids). Also pins the transport and url_kind lists.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  SALESNAV_OPEN_STATUSES, SALESNAV_STATUS_CODES, SALESNAV_PAUSE_CODES, SALESNAV_RUN_STATUSES, SALESNAV_TRANSPORTS, SALESNAV_URL_KINDS,
} from '../../services/salesNav/contract';

const SQL = readFileSync(join(process.cwd(), 'supabase/migrations/20270217000073_salesnav_extraction_runs.sql'), 'utf8');
const SQL020 = readFileSync(join(process.cwd(), 'supabase/migrations/20270315000020_salesnav_run_lease_fencing.sql'), 'utf8');
const ROLLBACK020 = readFileSync(join(process.cwd(), 'supabase/migrations/rollbacks/salesnav_run_lease_fencing_rollback.sql'), 'utf8');
/** The one pair 020 adds (Workstream D). */
const WIDENED = ['engine_offline', 'lease_unconfirmed'];

/** Parse the status_code CHECK into { status: codes[] } (open statuses map to []). Pure. */
export function parseStatusCodeCheck(sql: string): Record<string, string[]> {
  const start = sql.indexOf('CONSTRAINT salesnav_extraction_runs_status_code CHECK (');
  if (start < 0) throw new Error('status_code CHECK not found');
  // 073 (inside CREATE TABLE) ends '\n  ),'; 020 and its rollback (ALTER TABLE ... ADD CONSTRAINT) end '\n  );'
  const ends = ['\n  ),', '\n  );'].map((t) => sql.indexOf(t, start)).filter((i) => i > start);
  if (!ends.length) throw new Error('status_code CHECK end not found');
  const end = Math.min(...ends);
  const body = sql.slice(start, end);
  const out: Record<string, string[]> = {};
  const quoted = (s: string) => [...s.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  for (const clause of body.split(/\n\s*(?:OR\s+)?\(/).slice(1)) {
    const open = /^status IN \(([^)]*)\) AND status_code IS NULL\)/.exec(clause.trim());
    if (open) { for (const st of quoted(open[1])) out[st] = []; continue; }
    const m = /^status\s*=\s*'([a-z_]+)'\s+AND status_code (?:=|IN)\s*([\s\S]*)$/.exec(clause.trim());
    if (!m) throw new Error(`unparsed clause: ${clause.trim().slice(0, 60)}`);
    out[m[1]] = quoted(m[2]).sort();
  }
  return out;
}

const contractPairs = (): Record<string, string[]> => {
  const out: Record<string, string[]> = { queued: [], running: [] };
  for (const [st, codes] of Object.entries({ ...SALESNAV_STATUS_CODES, ...SALESNAV_PAUSE_CODES })) {
    out[st] = [...(codes as readonly string[])].sort();
  }
  return out;
};

const without = (o: Record<string, string[]>, k: string) => { const c = { ...o }; delete c[k]; return c; };
/** The open statuses of the `(status IN (...)) = (closed_at IS NULL)` CHECK. */
const closedAtOpen = (sql: string): string[] => {
  const m = /salesnav_extraction_runs_closed_at CHECK \(\s*\(status IN \(([^)]*)\)\) = \(closed_at IS NULL\)\)/.exec(sql);
  if (!m) throw new Error('closed_at CHECK not found');
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
};
/** The open statuses of the one-open-run-per-member unique index predicate. */
const indexOpen = (sql: string): string[] => {
  const m = /salesnav_extraction_runs_one_open_per_member\s+ON public\.salesnav_extraction_runs \(member_id\)\s+WHERE status IN \(([^)]*)\)/.exec(sql);
  if (!m) throw new Error('open-run index not found');
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
};

describe('the EFFECTIVE (020) (status, code) CHECK == contract.ts closed sets', () => {
  it('every status, and every code per status, is identical', () => {
    expect(parseStatusCodeCheck(SQL020)).toEqual(contractPairs());
  });
  it('the CHECK covers exactly SALESNAV_RUN_STATUSES', () => {
    expect(Object.keys(parseStatusCodeCheck(SQL020)).sort()).toEqual([...SALESNAV_RUN_STATUSES].sort());
  });
  it('020 drops 073\'s NAMED constraints before re-adding them (073 is never edited)', () => {
    expect(SQL020).toMatch(/DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code;\s*ALTER TABLE public\.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_status_code CHECK \(/);
    expect(SQL020).toMatch(/DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_closed_at;\s*ALTER TABLE public\.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_closed_at CHECK \(/);
    expect(SQL020).toMatch(/DROP INDEX IF EXISTS public\.salesnav_extraction_runs_one_open_per_member;/);
  });
  it('020\'s closed_at open set and open-run index == SALESNAV_OPEN_STATUSES', () => {
    expect(closedAtOpen(SQL020)).toEqual([...SALESNAV_OPEN_STATUSES].sort());
    expect(indexOpen(SQL020)).toEqual([...SALESNAV_OPEN_STATUSES].sort());
  });
  it('CONTROL: a status present on one side only is caught', () => {
    expect(parseStatusCodeCheck(SQL020)).not.toEqual({ ...contractPairs(), paused_other: ['x'] });
    expect(parseStatusCodeCheck(SQL020)).not.toEqual(without(contractPairs(), 'paused_engine_unavailable'));
  });
});

describe('073 == the effective CHECK minus exactly the one widened pair; the 020 rollback restores 073 exactly', () => {
  it('073\'s pairs are the contract minus paused_engine_unavailable, and 020 adds exactly that pair', () => {
    expect(parseStatusCodeCheck(SQL)).toEqual(without(contractPairs(), 'paused_engine_unavailable'));
    expect(parseStatusCodeCheck(SQL020).paused_engine_unavailable).toEqual(WIDENED);
    expect(without(parseStatusCodeCheck(SQL020), 'paused_engine_unavailable')).toEqual(parseStatusCodeCheck(SQL));
  });
  it('the rollback\'s restored CHECK, closed_at set and index are 073\'s', () => {
    expect(parseStatusCodeCheck(ROLLBACK020)).toEqual(parseStatusCodeCheck(SQL));
    expect(closedAtOpen(ROLLBACK020)).toEqual(closedAtOpen(SQL));
    expect(indexOpen(ROLLBACK020)).toEqual(indexOpen(SQL));
    expect(closedAtOpen(SQL)).toEqual(SALESNAV_OPEN_STATUSES.filter((x) => x !== 'paused_engine_unavailable').sort());
  });
  it('the rollback refuses while any run is paused_engine_unavailable', () => {
    expect(ROLLBACK020).toMatch(/WHERE status = 'paused_engine_unavailable';\s*IF v_n > 0 THEN\s*RAISE EXCEPTION/);
  });
});

describe('073 (status, code) CHECK parser controls', () => {

  it('CONTROL: a code added only to the SQL is caught', () => {
    const drifted = SQL.replace("status_code = 'user_cancelled'", "status_code IN ('user_cancelled', 'admin_cancelled')");
    expect(drifted).not.toBe(SQL);
    expect(parseStatusCodeCheck(drifted)).not.toEqual(without(contractPairs(), 'paused_engine_unavailable'));
  });

  it('CONTROL: a status dropped from the SQL is caught', () => {
    const drifted = SQL.replace(/\n\s*OR \(status = 'cancelled'[^\n]*/, '');
    expect(drifted).not.toBe(SQL);
    expect(parseStatusCodeCheck(drifted)).not.toEqual(without(contractPairs(), 'paused_engine_unavailable'));
  });
});

describe('073 transport and url_kind lists == contract.ts', () => {
  const listIn = (name: string): string[] => {
    const m = new RegExp(`CONSTRAINT ${name} CHECK \\(\\w+ IN \\(([^)]*)\\)\\)`).exec(SQL);
    if (!m) throw new Error(`${name} not found`);
    return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
  };
  it('transports (all three tables)', () => {
    for (const c of ['salesnav_member_bindings_transport', 'salesnav_extraction_runs_transport']) {
      expect(listIn(c)).toEqual([...SALESNAV_TRANSPORTS].sort());
    }
  });
  it('url kinds', () => {
    expect(listIn('salesnav_extraction_runs_url_kind')).toEqual([...SALESNAV_URL_KINDS].sort());
  });
});
