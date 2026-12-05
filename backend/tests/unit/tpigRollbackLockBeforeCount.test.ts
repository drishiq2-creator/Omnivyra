/**
 * SN agreement gaps (Agent A, 2026-12-05).
 *
 * GAP A-2: rollbacks/tpig_agreement_documents_and_requests_rollback.sql COUNTED the evidence tables and DROPPED them
 * later without a lock. An acceptance in flight during the rollback (its INSERT not yet committed, so invisible to the
 * count) commits while DROP TABLE waits for its lock - and is then dropped with the table, leaving an orphan
 * 'tpig_provider_agreement' consent row with no document. Reproduced on a local PostgreSQL 17 cluster
 * (round33/tpig-0312-package/verification T11 / G6).
 *
 * G finding 1-3 (deadlock): taking a WEAKER lock first and letting a later ALTER / DROP upgrade it deadlocks against an
 * app transaction that reads the table and then writes it (G7: the app transaction is killed). So every rollback takes
 * the STRONGEST lock it will need (ACCESS EXCLUSIVE), on EVERY table it will touch, FIRST, before it counts anything.
 * Waits are bounded by lock_timeout. G D2-1: for the documents rollback this REDUCES but cannot fully avoid deadlock -
 * tpig_record_acceptance READS integration_agreement_documents (its idempotency check) before it writes
 * consent_records, so no single lock order matches every acceptance; on 'deadlock detected' the rollback's
 * transaction rolled back, nothing changed, re-run (owner step). The fixed order is consent_records, companies,
 * documents, requests.
 *
 * TPIG 0312-2 prod blocker (CT 2026-12-05): the apply role may not own storage.objects, so the documents rollback
 * touches storage.objects (lock + DROP POLICY) ONLY when the policy exists.
 *
 * What is pinned here is statement ORDER in the files; the behaviour (no evidence loss, no deadlock) is proven on PG17
 * by the package verification (T11 race, T13 G7 deadlock scenarios).
 */
import * as fs from 'fs';
import * as path from 'path';

const DIR = path.join(__dirname, '..', '..', '..', 'supabase', 'migrations', 'rollbacks');
const read = (f: string) => fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r/g, '');
/** Statement text without line comments (a comment that mentions LOCK must not satisfy the pin). */
const code = (s: string) => s.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');

function firstIndex(s: string, re: RegExp): number { const m = re.exec(s); return m ? m.index : -1; }
const aeLock = (table: string) => new RegExp(`LOCK\\s+TABLE\\s+${table.replace('.', '\\.')}\\s+IN\\s+ACCESS\\s+EXCLUSIVE\\s+MODE`, 'i');

describe('A-2 / G 1-3: a TPIG rollback takes its final lock on every table FIRST, before counting', () => {
  it('documents/requests rollback: consent_records, companies, documents, requests - ACCESS EXCLUSIVE, in that fixed order, before the count', () => {
    const s = code(read('tpig_agreement_documents_and_requests_rollback.sql'));
    const count = firstIndex(s, /count\(\*\)/i);
    expect(count).toBeGreaterThan(0);
    const order = ['public.consent_records', 'public.companies', 'public.integration_agreement_documents', 'public.integration_agreement_requests']
      .map((t) => ({ t, at: firstIndex(s, aeLock(t)) }));
    for (const o of order) expect({ t: o.t, locked: o.at >= 0, beforeCount: o.at >= 0 && o.at < count }).toEqual({ t: o.t, locked: true, beforeCount: true });
    const ats = order.map((o) => o.at);
    expect(ats).toEqual([...ats].sort((a, b) => a - b));
  });
  it.each([
    ['consent_records_tpig_acks_rollback.sql', 'public.consent_records'],
    ['email_jobs_tpig_agreement_notice_rollback.sql', 'public.email_jobs'],
  ])('%s: ACCESS EXCLUSIVE on %s BEFORE the count, and no weaker LOCK TABLE anywhere (no upgrade)', (f, table) => {
    const s = code(read(f));
    const count = firstIndex(s, /count\(\*\)/i);
    const lock = firstIndex(s, aeLock(table));
    expect({ locked: lock >= 0, beforeCount: lock >= 0 && lock < count }).toEqual({ locked: true, beforeCount: true });
    expect(s).not.toMatch(/LOCK\s+TABLE\s+[\w.]+\s+IN\s+(SHARE|ROW|EXCLUSIVE\s+MODE)/i);
  });
  it.each([
    ['tpig_agreement_documents_and_requests_rollback.sql'],
    ['consent_records_tpig_acks_rollback.sql'],
    ['email_jobs_tpig_agreement_notice_rollback.sql'],
  ])('%s bounds its lock wait (lock_timeout) so it never queues live traffic behind it for long', (f) => {
    expect(code(read(f))).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'\d+s'/i);
  });
  it('documents rollback: storage.objects is locked and its policy dropped ONLY when the policy exists', () => {
    const s = code(read('tpig_agreement_documents_and_requests_rollback.sql'));
    for (const stmt of [/LOCK TABLE storage\.objects IN ACCESS EXCLUSIVE MODE/, /DROP POLICY IF EXISTS tpig_agreements_deny_client_all ON storage\.objects/]) {
      const at = s.search(stmt);
      expect(at).toBeGreaterThan(0);
      const guard = s.slice(Math.max(0, s.lastIndexOf('IF ', at) - 5), at);
      expect(guard).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM pg_policy/);
    }
  });
  it('CONTROL: the reading is not vacuous - a SHARE ROW EXCLUSIVE lock is recognised as a weaker lock', () => {
    expect('LOCK TABLE public.x IN SHARE ROW EXCLUSIVE MODE').toMatch(/LOCK\s+TABLE\s+[\w.]+\s+IN\s+(SHARE|ROW|EXCLUSIVE\s+MODE)/i);
    expect('LOCK TABLE public.x IN ACCESS EXCLUSIVE MODE').not.toMatch(/LOCK\s+TABLE\s+[\w.]+\s+IN\s+(SHARE|ROW|EXCLUSIVE\s+MODE)/i);
  });
});
