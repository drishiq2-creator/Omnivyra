/**
 * D7 (Agent F, 2026-11-29): 20270315000060 adds salesnav_extraction_runs_status_code_required, a SEPARATE CHECK that
 * forbids a NULL status_code under every status that requires one (073's pair CHECK admits NULL: TRUE AND NULL = NULL,
 * and a NULL CHECK passes). Pins, against contract.ts:
 *   - the statuses allowed WITHOUT a code are exactly the contract's statuses that have no code map entry
 *     (today 'queued' and 'running'); every other status - incl. 020's paused_engine_unavailable - requires one;
 *   - it is a NEW name (073 is applied and never edited; 020 owns the re-created pair CHECK) added NOT VALID, validated
 *     only when no row violates it, under lock_timeout / statement_timeout;
 *   - it invents no code and changes no grant; the rollback is a plain DROP of that one constraint.
 * Behaviour (NULL refused for all nine, controls admitted, NOT VALID path with a violator, drift refusal, rollback) is
 * proven on real PostgreSQL by C:/omnivyra-archive/tools/agentF/f-migration-data-proof.sql (local PG17).
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { SALESNAV_PAUSE_CODES, SALESNAV_RUN_STATUSES, SALESNAV_STATUS_CODES } from '../../services/salesNav/contract';

const dir = join(process.cwd(), 'supabase/migrations');
const strip = (s: string) => s.replace(/--[^\n]*/g, '');
const SQL060 = strip(readFileSync(join(dir, '20270315000060_salesnav_runs_status_code_required.sql'), 'utf8'));
const RB060 = strip(readFileSync(join(dir, 'rollbacks/salesnav_runs_status_code_required_rollback.sql'), 'utf8'));
const SQL073 = readFileSync(join(dir, '20270217000073_salesnav_extraction_runs.sql'), 'utf8');

/** The open set of the 060 CHECK: `status IN ('a', 'b') OR status_code IS NOT NULL`. */
function codeFreeStatuses(sql: string): string[] {
  const m = /ADD CONSTRAINT salesnav_extraction_runs_status_code_required\s+CHECK \(status IN \(([^)]*)\) OR status_code IS NOT NULL\) NOT VALID;/.exec(sql);
  if (!m) throw new Error('060 CHECK not found in its expected shape');
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).sort();
}

const contractCodeFree = SALESNAV_RUN_STATUSES
  .filter((s) => !(s in SALESNAV_STATUS_CODES) && !(s in SALESNAV_PAUSE_CODES))
  .map(String).sort();

describe('20270315000060 salesnav_runs_status_code_required (D7)', () => {
  it('is the only migration at its version', () => {
    expect(readdirSync(dir).filter((f) => f.startsWith('20270315000060'))).toEqual(['20270315000060_salesnav_runs_status_code_required.sql']);
  });

  it('the statuses allowed WITHOUT a code are exactly the contract statuses that have no code set', () => {
    expect(contractCodeFree).toEqual(['queued', 'running']);
    expect(codeFreeStatuses(SQL060)).toEqual(contractCodeFree);
  });

  it('every status that has a contract code set - incl. 020 paused_engine_unavailable - is outside the code-free set', () => {
    const coded = [...Object.keys(SALESNAV_STATUS_CODES), ...Object.keys(SALESNAV_PAUSE_CODES)].sort();
    expect(coded).toContain('paused_engine_unavailable');
    expect(coded).toHaveLength(9);
    for (const s of coded) expect(codeFreeStatuses(SQL060)).not.toContain(s);
  });

  it('CONTROL: the parser fails a drifted copy (a coded status added to the code-free set)', () => {
    const drifted = SQL060.replace("CHECK (status IN ('queued', 'running') OR", "CHECK (status IN ('queued', 'running', 'failed') OR");
    expect(drifted).not.toEqual(SQL060);
    expect(codeFreeStatuses(drifted)).not.toEqual(contractCodeFree);
  });

  it('is a NEW constraint name: 073 is never edited and the 073/020 pair CHECK is not dropped or re-added', () => {
    expect(SQL073).not.toMatch(/status_code_required/);
    expect(SQL060).not.toMatch(/DROP CONSTRAINT[^;]*salesnav_extraction_runs_status_code\b(?!_)/);
    expect(SQL060).not.toMatch(/ADD CONSTRAINT salesnav_extraction_runs_status_code\b(?!_)/);
    expect(SQL060).toMatch(/md5\(pg_get_constraintdef\(oid\)\)[\s\S]*conname = 'salesnav_extraction_runs_status_code'/);
  });

  it('NOT VALID first; VALIDATE only when no row violates it; otherwise a NOTICE with the count and 061 named', () => {
    expect(SQL060).toMatch(/OR status_code IS NOT NULL\) NOT VALID;/);
    expect(SQL060).toMatch(/IF v_violators = 0 THEN\s+ALTER TABLE public\.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_status_code_required;/);
    expect(SQL060).toMatch(/RAISE NOTICE 'SCR: % existing run\(s\)[^']*20270315000061'/);
  });

  it('bounds its locks and statements (live Production table, K3)', () => {
    expect(SQL060).toMatch(/BEGIN;\s+SET LOCAL lock_timeout = '5s';\s+SET LOCAL statement_timeout = '120s';/);
    expect(RB060).toMatch(/BEGIN;\s+SET LOCAL lock_timeout = '5s';/);
  });

  it('writes no data, invents no code and grants nothing', () => {
    expect(SQL060).not.toMatch(/\bUPDATE\s+public\./i);
    expect(SQL060).not.toMatch(/\bINSERT\s+INTO\b|\bDELETE\s+FROM\b/i);
    expect(SQL060).not.toMatch(/\bGRANT\b|\bREVOKE\b/);
    expect(SQL060).toMatch(/the table ACL changed/);
  });

  it('refuses a same-name constraint with another definition (drift)', () => {
    expect(SQL060).toMatch(/exists with another definition \(drift\)/);
  });

  it('the rollback drops exactly that one constraint and proves the pair CHECK unchanged', () => {
    expect(RB060.match(/DROP CONSTRAINT/g)).toHaveLength(1);
    expect(RB060).toMatch(/DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code_required;/);
    expect(RB060).toMatch(/the 073\/020 status_code CHECK changed/);
    expect(RB060).not.toMatch(/\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bGRANT\b/);
  });
});
