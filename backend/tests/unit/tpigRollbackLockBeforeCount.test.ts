/**
 * SN agreement gaps (Agent A, 2026-12-05) - GAP A-2: rollbacks/tpig_agreement_documents_and_requests_rollback.sql
 * COUNTED the evidence tables and DROPPED them later without a lock. An acceptance in flight during the rollback
 * (its INSERT not yet committed, so invisible to the count) commits while DROP TABLE waits for its lock - and is then
 * dropped with the table, leaving an orphan 'tpig_provider_agreement' consent row with no document. Reproduced on a
 * local PostgreSQL 17 cluster: round33/tpig-0312-package/verification (test T11 R2-RACE: repo file -> "TABLE DROPPED
 * (the committed document is gone)"; package R2 -> REFUSED).
 *
 * Rule pinned here (statement order in the file; the behaviour is proven by T11): every evidence table is LOCKED in
 * ACCESS EXCLUSIVE mode BEFORE it is counted, and the waits are bounded. The two sibling rollbacks are pinned to the
 * same rule (they narrow a CHECK; a row landing after the count must be impossible, not merely fail the VALIDATE).
 */
import * as fs from 'fs';
import * as path from 'path';

const DIR = path.join(__dirname, '..', '..', '..', 'supabase', 'migrations', 'rollbacks');
const read = (f: string) => fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r/g, '');
/** Statement text without line comments (a comment that mentions LOCK must not satisfy the pin). */
const code = (s: string) => s.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');

function firstIndex(s: string, re: RegExp): number { const m = re.exec(s); return m ? m.index : -1; }

describe('A-2: a TPIG rollback locks the evidence it counts BEFORE counting it', () => {
  it('documents/requests rollback: both tables locked ACCESS EXCLUSIVE before the first count', () => {
    const s = code(read('tpig_agreement_documents_and_requests_rollback.sql'));
    const count = firstIndex(s, /count\(\*\)/i);
    expect(count).toBeGreaterThan(0);
    for (const t of ['integration_agreement_documents', 'integration_agreement_requests']) {
      const lock = firstIndex(s, new RegExp(`LOCK\\s+TABLE\\s+public\\.${t}\\s+IN\\s+ACCESS\\s+EXCLUSIVE\\s+MODE`, 'i'));
      expect({ t, locked: lock >= 0, beforeCount: lock >= 0 && lock < count }).toEqual({ t, locked: true, beforeCount: true });
    }
  });
  it.each([
    ['tpig_agreement_documents_and_requests_rollback.sql'],
    ['consent_records_tpig_acks_rollback.sql'],
    ['email_jobs_tpig_agreement_notice_rollback.sql'],
  ])('%s bounds its lock wait (lock_timeout) so it never queues live traffic behind it', (f) => {
    expect(code(read(f))).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'\d+s'/i);
  });
  it('consent_records rollback: the ledger is locked against INSERT before the TPIG rows are counted', () => {
    const s = code(read('consent_records_tpig_acks_rollback.sql'));
    const count = firstIndex(s, /count\(\*\)/i);
    const lock = firstIndex(s, /LOCK\s+TABLE\s+public\.consent_records\s+IN\s+SHARE\s+ROW\s+EXCLUSIVE\s+MODE/i);
    expect({ locked: lock >= 0, beforeCount: lock >= 0 && lock < count }).toEqual({ locked: true, beforeCount: true });
  });
  it('CONTROL: the email_jobs rollback (lock after count + re-check under the lock) is accepted by the same reading', () => {
    const s = code(read('email_jobs_tpig_agreement_notice_rollback.sql'));
    expect(firstIndex(s, /LOCK\s+TABLE\s+public\.email_jobs\s+IN\s+SHARE\s+ROW\s+EXCLUSIVE\s+MODE/i)).toBeGreaterThan(0);
  });
});
