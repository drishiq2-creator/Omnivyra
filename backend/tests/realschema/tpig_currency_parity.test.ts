/**
 * TPIG currency, the SQL side: reads the SAME fixture as the Node side (backend/tests/fixtures/tpigCurrencyParity.json;
 * Node: backend/tests/unit/tpigCurrencyParity.test.ts) and asks the real public.salesnav_allowance_limits AS APPLIED
 * (20270316000060; 20270316000100 does not change it - coordinator decision 2026-12-08) whether the Company Admin
 * attestation stamped with the case's acceptance counts (eligibility 'verified'). Expected = fixture.sql, and the
 * INVARIANT is checked on the REAL answers: SQL is never looser than Node (fixture.node), except fixture.knownSqlLooser.
 * Every case runs in a rolled-back transaction.
 */
import fixture from '../fixtures/tpigCurrencyParity.json';
import { db, inRollback } from './setup';

type Row = { id: string; text: string; grantedAt: string; revoked: boolean; version?: string };
type Case = { name: string; catalogue: string; catalogueVersion?: string; stamped: string | null; rows: Row[]; node: boolean; sql: boolean };
const CASES = fixture.cases as Case[];
const USER = 'a0000000-0000-4000-8000-0000000000c1';
const textOf = (k: string) => (fixture.texts as Record<string, string>)[k];
const idOf = (k: string) => (fixture.rowIds as Record<string, string>)[k];
const versionOfRow = (c: Case, id: string | null) => c.rows.find((r) => r.id === id)?.version ?? fixture.version;

async function sqlCounts(c: Case): Promise<{ counts: boolean; eligibility: string }> {
  await db.query(`INSERT INTO public.companies (id, name) VALUES ($1, 'Parity Co') ON CONFLICT (id) DO NOTHING`, [fixture.organizationId]);
  await db.query(`INSERT INTO public.salesnav_member_owner (member_id, organization_id) VALUES ($1, $2)`, [fixture.memberId, fixture.organizationId]);
  for (const r of c.rows) {
    await db.query(
      `INSERT INTO public.consent_records (id, organization_id, platform, capability, consent_version, granted_at, revoked_at, metadata)
       VALUES ($1, $2, $3, 'tpig_provider_agreement', $4, $5::timestamptz, CASE WHEN $6 THEN '2027-03-12T00:00:00Z'::timestamptz END, $7::jsonb)`,
      [idOf(r.id), fixture.organizationId, fixture.platform, r.version ?? fixture.version, r.grantedAt, r.revoked,
        JSON.stringify({ text_sha256: textOf(r.text), agreement_status: 'approved', agreement_id: fixture.agreementId })]);
  }
  if (c.stamped) {
    await db.query(
      `INSERT INTO public.salesnav_account_eligibility (organization_id, member_id, provider, product, mechanism, verified_by, evidence_ref,
         expires_at, updated_by, actor_role, tpig_consent_record_id, agreement_version, consent_text_version, consent_text_hash)
       VALUES ($1, $2, 'linkedin', 'sales_navigator', 'company_admin_seat_attestation', $3, 'ATT-PARITY-1', now() + interval '30 days', $3,
               'company_admin', $4, $5, 'v1', $6)`,
      [fixture.organizationId, fixture.memberId, USER, idOf(c.stamped), versionOfRow(c, c.stamped), 'c'.repeat(64)]);
  }
  const { rows } = await db.query(`SELECT eligibility FROM public.salesnav_allowance_limits($1, $2)`, [fixture.organizationId, fixture.memberId]);
  return { counts: rows[0].eligibility === 'verified', eligibility: rows[0].eligibility };
}

describe('TPIG currency: the SQL side (salesnav_allowance_limits as applied, 060)', () => {
  const real: Array<{ name: string; node: boolean; sql: boolean }> = [];

  it('the function is the APPLIED 060 body (100 does not change it)', async () => {
    const { rows } = await db.query(`SELECT md5(prosrc) AS m FROM pg_proc WHERE oid = 'public.salesnav_allowance_limits(uuid, text)'::regprocedure`);
    expect(rows[0].m).toBe('5fcc843c4802147d8d39d30417c020f1');
  });

  it.each(CASES.map((c) => [c.name, c] as const))('%s: SQL answer = fixture.sql', (_n, c) => inRollback(async () => {
    const r = await sqlCounts(c);
    real.push({ name: c.name, node: c.node, sql: r.counts });
    expect([c.name, r.counts]).toEqual([c.name, c.sql]);
    // a stamped attestation that does not count is 'lapsed' (never silently 'unverified'); no stamp -> 'unverified'
    if (!r.counts) expect(r.eligibility).toBe(c.stamped ? 'lapsed' : 'unverified');
  }));

  it('INVARIANT on the REAL answers: SQL never looser than Node, except exactly fixture.knownSqlLooser', () => {
    expect(real).toHaveLength(CASES.length);
    expect(real.filter((x) => !x.node && x.sql).map((x) => x.name).sort()).toEqual([...fixture.knownSqlLooser].sort());
  });
});
