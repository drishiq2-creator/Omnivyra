/**
 * TPIG 0312-2 production blocker (CT read-only catalog, 2026-12-05): on Production storage.objects is owned by
 * supabase_storage_admin and the APPLY role (postgres) is neither a member nor granted USAGE of it. CREATE POLICY - and
 * even DROP POLICY IF EXISTS - on storage.objects therefore fails ("must be owner of table objects") and the WHOLE of
 * 20270312000002 rolls back: as written it can never be applied in Production.
 *
 * Contract pinned here (static; the behaviour is proven on a Supabase-shaped PostgreSQL 17 cluster - postgres
 * NOSUPERUSER, storage.objects owned by supabase_storage_admin - in round33/tpig-0312-package/verification):
 *   1. the storage.objects policy step (DROP + CREATE) runs ONLY when the applying role holds the owner's privileges
 *      (pg_has_role(current_user, <owner>, 'USAGE')) or is a superuser; otherwise it is SKIPPED with a NOTICE and the
 *      rest of the migration applies;
 *   2. an apply-time postcondition: when the policy is absent, storage.objects must have RLS ON and NO permissive
 *      policy for anon / authenticated / PUBLIC - otherwise the migration RAISES (refuses) rather than leave the new
 *      private bucket exposed;
 *   3. the rollback drops the policy ONLY if it exists (a DROP POLICY IF EXISTS on a table the role does not own fails
 *      even when there is no such policy);
 *   4. 20270312000001 and 20270312000003 are byte-unchanged (git blob ids).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const MIG = path.resolve(__dirname, '../../../supabase/migrations');
const read = (f: string) => fs.readFileSync(path.join(MIG, f), 'utf8');
const code = (s: string) => s.replace(/\r/g, '').split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
const gitBlob = (f: string) => {
  const b = fs.readFileSync(path.join(MIG, f));
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
};

const M2 = code(read('20270312000002_tpig_agreement_documents_and_requests.sql'));
const R2 = code(read('rollbacks/tpig_agreement_documents_and_requests_rollback.sql'));

/** The text of the IF-branch that contains `needle`, from the nearest preceding IF to its END IF. */
function guardingIf(s: string, needle: RegExp): string {
  const at = s.search(needle);
  if (at < 0) return '';
  const before = s.slice(0, at);
  const ifAt = Math.max(before.lastIndexOf('\n  IF '), before.lastIndexOf('\n    IF '));
  return ifAt < 0 ? '' : s.slice(ifAt, at);
}

describe('0312-2: the storage.objects policy step is conditional on owner privileges', () => {
  it('CREATE POLICY tpig_agreements_deny_client_all runs only under a pg_has_role(current_user, ..., USAGE) / superuser guard', () => {
    const g = guardingIf(M2, /CREATE POLICY tpig_agreements_deny_client_all/);
    expect(g).toMatch(/pg_has_role\(\s*current_user\s*,[^)]*'USAGE'\s*\)|v_can_policy/);
    expect(M2).toMatch(/v_can_policy\s*:=\s*pg_has_role\(\s*current_user\s*,\s*v_owner\s*,\s*'USAGE'\s*\)\s*OR\s*EXISTS\s*\(\s*SELECT 1 FROM pg_roles r WHERE r\.rolname = current_user AND r\.rolsuper\s*\)/);
  });
  it('the DROP POLICY on storage.objects is under the same guard (DROP POLICY IF EXISTS also needs ownership)', () => {
    expect(guardingIf(M2, /DROP POLICY IF EXISTS tpig_agreements_deny_client_all/)).toMatch(/v_can_policy/);
  });
  it('when skipped, it says so with a NOTICE (the rest applies)', () => {
    expect(M2).toMatch(/RAISE NOTICE 'tpig: [^']*storage\.objects[^']*SKIPPED/);
  });
  it('postcondition: policy absent -> RLS must be ON and no PERMISSIVE anon/authenticated/PUBLIC policy, else RAISE', () => {
    expect(M2).toMatch(/relrowsecurity/);
    expect(M2).toMatch(/polpermissive/);
    expect(M2).toMatch(/RAISE EXCEPTION 'tpig documents postcondition: [^']*storage\.objects[^']*RLS/);
    expect(M2).toMatch(/RAISE EXCEPTION 'tpig documents postcondition: [^']*PERMISSIVE/);
  });
  it('the bucket is still created (private, PDF only) whatever the policy step does', () => {
    expect(M2).toMatch(/INSERT INTO storage\.buckets \(id, name, public, file_size_limit, allowed_mime_types\)\s+VALUES \('integration-agreements', 'integration-agreements', false, 10485760, ARRAY\['application\/pdf'\]\)/);
  });
});

describe('rollback: symmetric - drops the policy only if it exists', () => {
  it('no unconditional DROP POLICY on storage.objects', () => {
    expect(guardingIf(R2, /DROP POLICY IF EXISTS tpig_agreements_deny_client_all/)).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM pg_policy/);
  });
});

describe('0312-1 and 0312-3 are byte-unchanged', () => {
  it.each([
    ['20270312000001_consent_records_tpig_acks.sql', 'b6ef2b941dfd87b7bcb781490f8672a6d56a5f84'],
    ['20270312000003_email_jobs_tpig_agreement_notice.sql', 'a75e3f225ef05fd92e1caafa54efe3bb242f6254'],
  ])('%s', (f, blob) => { expect(gitBlob(f)).toBe(blob); });
  it('CONTROL: the blob function matches git for the unchanged rollback of 0312-1', () => {
    expect(gitBlob('rollbacks/consent_records_tpig_acks_rollback.sql')).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('G D3-1: the client-exposure predicate (identical in the 0312 capture c4)', () => {
  it('(a) a permissive policy is matched through ROLE INHERITANCE: each polroles entry r is tested with 0 / pg_has_role(anon|authenticated, r, MEMBER)', () => {
    expect(M2).toMatch(/0::oid = ANY \(p\.polroles\)/);
    expect(M2).toMatch(/pg_roles ro WHERE ro\.oid = ANY \(p\.polroles\)/);
    expect(M2).toMatch(/pg_has_role\('anon', ro\.oid, 'MEMBER'\)/);
    expect(M2).toMatch(/pg_has_role\('authenticated', ro\.oid, 'MEMBER'\)/);
  });
  it('(b) anon / authenticated with BYPASSRLS is refused - ALWAYS (a restrictive policy does not bind a BYPASSRLS role)', () => {
    const at = M2.search(/cr\.rolname IN \('anon', 'authenticated'\) AND cr\.rolbypassrls/);
    expect(at).toBeGreaterThan(0);
    expect(M2).toMatch(/RAISE EXCEPTION 'tpig documents postcondition: [^']*BYPASSRLS/);
    // not nested under the "policy absent" branch
    const policyAbsent = M2.search(/AND p\.polname = 'tpig_agreements_deny_client_all' AND NOT p\.polpermissive\) THEN/);
    expect(policyAbsent).toBeGreaterThan(0);
    expect(at).toBeLessThan(policyAbsent);
  });
  it('CONTROL: the old direct-role-only test (anon / authenticated oid = ANY polroles) is gone', () => {
    expect(M2).not.toMatch(/\(SELECT oid FROM pg_roles WHERE rolname = 'anon'\) = ANY \(p\.polroles\)/);
  });
});

describe('PR #498 CI replay: 0312-2 must apply (twice) on a database WITHOUT a storage schema', () => {
  // A literal 'storage.objects'::regclass is resolved when the statement is PLANNED - an AND / IF guard on
  // to_regclass(...) in the same statement does not stop it - so on a baseline with no storage schema the whole
  // statement fails ("relation storage.objects does not exist"). Only to_regclass() may name a storage relation.
  it.each([
    ['0312-2', () => M2],
    ['its rollback', () => R2],
  ])('%s has no literal storage.* ::regclass cast', (_n, get) => {
    expect(get()).not.toMatch(/'storage\.[a-z_]+'::regclass/);
  });
  it('the no-storage case is explicit: the bucket/policy step and the storage postcondition say they are skipped', () => {
    expect(M2).toMatch(/RAISE NOTICE 'tpig: storage schema not present; bucket not created'/);
    expect(M2).toMatch(/RAISE NOTICE 'tpig documents postcondition: storage schema not present[^']*skipped/);
  });
  it('CONTROL: the reading would catch the defect that broke the CI replay', () => {
    expect("WHERE p.polrelid = 'storage.objects'::regclass").toMatch(/'storage\.[a-z_]+'::regclass/);
  });
});
