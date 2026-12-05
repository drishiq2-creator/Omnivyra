/**
 * 20270316000050 salesnav_daily_allowance (round32 Package G; supersedes the never-applied 040), on the real schema:
 *  - eligibility: no account row / unverified / free -> 0; verified Sales Navigator -> the policy default 150;
 *  - the absolute per-account ceiling 200 and the Super Admin policy max (least());
 *  - company allowance = SUM of eligible, unsuspended, OWNED accounts, capped by the entitlement;
 *  - an account never exceeds its own allocation while the company has room;
 *  - IDEMPOTENT keys: the same key replays the original grant and charges nothing (sequential and in a two-session
 *    race), a key reused for another member is an error;
 *  - a genuine two-session race on the company count never passes the allowance (control: one below, both granted);
 *  - the audit trail is written by the database, and service_role can neither forge nor edit it, nor the ledger.
 * The PG17 throwaway replay (C:/omnivyra-archive/tools/snda/snda-replay.sh) covers the same plus the rollback guard.
 */
import { Client } from 'pg';
import { db, seedTenants, ORG_A, ORG_B } from './setup';

const url = process.env.W6_DB_URL as string;
const DAY = '2026-11-21';
const M1 = 'ACoAAAsndaTest00001';
const M2 = 'ACoAAAsndaTest00002';
const M3 = 'ACoAAAsndaTest00003';
const ACTOR = '00000000-0000-4000-8000-0000000000aa';

const reserve = (c: Client | typeof db, org: string, member: string, n: number, key: string, unit = 'imported_lead') =>
  c.query('SELECT * FROM public.salesnav_allowance_reserve($1, $2, $3::date, $4, $5, $6)', [org, member, DAY, n, key, unit]);
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? 'error'; }
}
const own = (member: string, org: string) =>
  db.query('INSERT INTO public.salesnav_member_owner (member_id, organization_id) VALUES ($1, $2)', [member, org]);
/**
 * G-3: eligibility is Super Admin SEAT EVIDENCE (salesnav_account_eligibility); 'sales_navigator' records a valid
 * record, anything else removes it (a free / unverified account has none). The allocation row has no category.
 */
async function account(org: string, member: string, category: string, allocation: number | null = null) {
  if (category === 'sales_navigator') {
    await db.query(`INSERT INTO public.salesnav_account_eligibility (organization_id, member_id, provider, product, mechanism, verified_by,
                      evidence_ref, expires_at, updated_by, actor_role)
                    VALUES ($1, $2, 'linkedin', 'sales_navigator', 'super_admin_seat_evidence', $3, 'RS-SEAT-1', now() + interval '30 days', $3, 'super_admin')
                    ON CONFLICT (organization_id, member_id, provider, product) DO UPDATE SET revoked_by = NULL, updated_by = EXCLUDED.updated_by`,
      [org, member, ACTOR]);
  } else {
    await db.query('DELETE FROM public.salesnav_account_eligibility WHERE organization_id = $1 AND member_id = $2', [org, member]);
  }
  return db.query(`INSERT INTO public.salesnav_account_allowance (organization_id, member_id, provider, product, daily_allocation, updated_by, actor_role)
            VALUES ($1, $2, 'linkedin', 'sales_navigator', $3, $4, 'company_admin')
            ON CONFLICT (organization_id, member_id, provider, product) DO UPDATE
              SET daily_allocation = EXCLUDED.daily_allocation, updated_by = EXCLUDED.updated_by, actor_role = EXCLUDED.actor_role`,
  [org, member, allocation, ACTOR]);
}
/** Owner 2026-12-04: no entitlement row = 0 (fail closed); entitlement_daily is NOT NULL. */
const entitlement = (org: string, n: number, suspended = false) =>
  db.query(`INSERT INTO public.salesnav_company_allowance (organization_id, provider, product, entitlement_daily, suspended, updated_by, actor_role)
            VALUES ($1, 'linkedin', 'sales_navigator', $2, $3, $4, 'super_admin')
            ON CONFLICT (organization_id, provider, product) DO UPDATE SET entitlement_daily = EXCLUDED.entitlement_daily,
              suspended = EXCLUDED.suspended, revoked_by = NULL, updated_by = EXCLUDED.updated_by, actor_role = EXCLUDED.actor_role`, [org, n, suspended, ACTOR]);
const companyConsumed = async (org: string): Promise<number> =>
  (await db.query('SELECT consumed FROM public.salesnav_company_allowance_usage WHERE organization_id = $1 AND usage_day = $2', [org, DAY])).rows[0]?.consumed ?? 0;
const memberConsumed = async (m: string): Promise<number> =>
  (await db.query('SELECT consumed FROM public.salesnav_daily_quota WHERE member_id = $1 AND usage_day = $2', [m, DAY])).rows[0]?.consumed ?? 0;

beforeAll(async () => { await seedTenants(); });
beforeEach(async () => {
  for (const m of [M1, M2, M3]) await own(m, ORG_A);
  await entitlement(ORG_A, 100000);       // entitled by default here; the no-entitlement case is its own test
});
afterEach(async () => {
  // the ledger / audit are immutable to service_role; the realschema harness connects as the owner and cleans up
  await db.query('DELETE FROM public.salesnav_allowance_reservations WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query('DELETE FROM public.salesnav_company_allowance_usage WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query('DELETE FROM public.salesnav_account_allowance WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query('DELETE FROM public.salesnav_account_eligibility WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query('DELETE FROM public.salesnav_company_allowance WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query("DELETE FROM public.salesnav_allowance_policy WHERE updated_by = $1", [ACTOR]);
  await db.query('DELETE FROM public.salesnav_allowance_config_audit WHERE actor_id = $1', [ACTOR]);
  await db.query(`DELETE FROM public.salesnav_daily_quota WHERE member_id LIKE 'ACoAAAsndaTest%'`);
  await db.query(`DELETE FROM public.salesnav_member_owner WHERE member_id LIKE 'ACoAAAsndaTest%'`);
});

describe('eligibility gives the allowance; nothing else does', () => {
  it('owner 2026-12-04: no company ENTITLEMENT row -> 0 company_not_entitled (fail closed); a revoked one too; replays too', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    expect((await reserve(db, ORG_A, M1, 2, 'salesnav_run:n1')).rows[0]).toMatchObject({ granted: 2, refusal: null });   // control: entitled
    await db.query(`UPDATE public.salesnav_company_allowance SET revoked_by = $2, updated_by = $2 WHERE organization_id = $1`, [ORG_A, ACTOR]);
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:n2')).rows[0]).toMatchObject({ granted: 0, refusal: 'company_not_entitled', company_allowance: 0 });
    expect((await reserve(db, ORG_A, M1, 2, 'salesnav_run:n1')).rows[0]).toMatchObject({ granted: 0, replayed: false, refusal: 'company_not_entitled' });
    await db.query('DELETE FROM public.salesnav_company_allowance WHERE organization_id = $1', [ORG_A]);
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:n3')).rows[0]).toMatchObject({ granted: 0, refusal: 'company_not_entitled' });
    expect(await codeOf(db.query(`INSERT INTO public.salesnav_company_allowance (organization_id, provider, product, entitlement_daily, updated_by, actor_role)
      VALUES ($1, 'linkedin', 'sales_navigator', NULL, $2, 'super_admin')`, [ORG_A, ACTOR]))).toBe('23502');
  });
  it('no account row (unverified) -> 0 not_eligible, nothing written', async () => {
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:e1')).rows[0]).toMatchObject({ granted: 0, refusal: 'not_eligible', member_allowance: 0 });
    expect(await memberConsumed(M1)).toBe(0);
    expect(await companyConsumed(ORG_A)).toBe(0);
  });
  it('a free account (no seat evidence) -> 0 not_eligible', async () => {
    await account(ORG_A, M1, 'linkedin_free');
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:e2')).rows[0]).toMatchObject({ granted: 0, refusal: 'not_eligible' });
  });
  it('control: a verified Sales Navigator account with NO policy row -> the owner default 200', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    expect((await reserve(db, ORG_A, M1, 25, 'salesnav_run:e3')).rows[0]).toMatchObject({ granted: 25, member_allowance: 200, remaining: 175, refusal: null });
  });
  it('another company (not the owner) -> not_owner, nothing written', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    expect((await reserve(db, ORG_B, M1, 1, 'salesnav_run:e4')).rows[0]).toMatchObject({ granted: 0, refusal: 'not_owner' });
    expect(await memberConsumed(M1)).toBe(0);
  });
  it('a profile view or a search row is not this unit (22023)', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    expect(await codeOf(reserve(db, ORG_A, M1, 1, 'salesnav_run:e5', 'profile_view'))).toBe('22023');
    expect(await codeOf(reserve(db, ORG_A, M1, 1, 'salesnav_run:e6', 'search_row'))).toBe('22023');
  });
});

describe('ceilings, the policy, the aggregate', () => {
  it('the allocation is bounded 0..200 by the database; the policy max caps it; free max must be 0', async () => {
    expect(await codeOf(account(ORG_A, M1, 'sales_navigator', 201))).toBe('23514');
    expect(await codeOf(db.query(`INSERT INTO public.salesnav_allowance_policy VALUES ('linkedin','sales_navigator','sales_navigator',150,201,now(),$1,'super_admin')`, [ACTOR]))).toBe('23514');
    expect(await codeOf(db.query(`INSERT INTO public.salesnav_allowance_policy VALUES ('linkedin','sales_navigator','linkedin_free',0,1,now(),$1,'super_admin')`, [ACTOR]))).toBe('23514');
    await account(ORG_A, M1, 'sales_navigator', 200);
    expect((await db.query('SELECT member_allowance FROM public.salesnav_allowance_limits($1, $2)', [ORG_A, M1])).rows[0].member_allowance).toBe(200);
    await db.query(`INSERT INTO public.salesnav_allowance_policy VALUES ('linkedin','sales_navigator','sales_navigator',120,180,now() - interval '1 second',$1,'super_admin')`, [ACTOR]);
    expect((await db.query('SELECT member_allowance FROM public.salesnav_allowance_limits($1, $2)', [ORG_A, M1])).rows[0].member_allowance).toBe(180);
  });
  it('company allowance = SUM of eligible accounts, capped by the entitlement; suspension -> 0', async () => {
    await account(ORG_A, M1, 'sales_navigator', 100);
    await account(ORG_A, M2, 'sales_navigator', 50);
    await account(ORG_A, M3, 'linkedin_free');
    const lim = async () => (await db.query('SELECT company_allowance FROM public.salesnav_allowance_limits($1, $2)', [ORG_A, M1])).rows[0].company_allowance;
    expect(await lim()).toBe(150);
    await entitlement(ORG_A, 120);
    expect(await lim()).toBe(120);
    await entitlement(ORG_A, 120, true);
    expect(await lim()).toBe(0);
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:s1')).rows[0]).toMatchObject({ granted: 0, refusal: 'company_suspended' });
  });
  it('an account never exceeds its OWN allocation while the company has room', async () => {
    await account(ORG_A, M1, 'sales_navigator', 10);
    await account(ORG_A, M2, 'sales_navigator', 150);
    expect((await reserve(db, ORG_A, M1, 11, 'salesnav_run:o1')).rows[0]).toMatchObject({ granted: 0, refusal: 'exhausted', remaining: 10, company_remaining: 160 });
    expect((await reserve(db, ORG_A, M1, 10, 'salesnav_run:o2')).rows[0]).toMatchObject({ granted: 10 });
    expect((await reserve(db, ORG_A, M1, 1, 'salesnav_run:o3')).rows[0]).toMatchObject({ granted: 0, refusal: 'exhausted' });
  });
});

describe('idempotent reservation keys', () => {
  it('the same key replays the ORIGINAL grant and charges nothing', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    expect((await reserve(db, ORG_A, M1, 5, 'salesnav_run:k1')).rows[0]).toMatchObject({ granted: 5, replayed: false });
    expect((await reserve(db, ORG_A, M1, 9, 'salesnav_run:k1')).rows[0]).toMatchObject({ granted: 5, replayed: true });
    expect(await memberConsumed(M1)).toBe(5);
    expect(await companyConsumed(ORG_A)).toBe(5);
  });
  it('a key reused for another member is an error (nothing charged)', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    await account(ORG_A, M2, 'sales_navigator');
    await reserve(db, ORG_A, M1, 5, 'salesnav_run:k2');
    expect(await codeOf(reserve(db, ORG_A, M2, 5, 'salesnav_run:k2'))).toBe('22023');
    expect(await memberConsumed(M2)).toBe(0);
  });
  it('two sessions with the SAME key at once -> one grant, one replay, charged once', async () => {
    await account(ORG_A, M1, 'sales_navigator');
    const c1 = new Client({ connectionString: url });
    const c2 = new Client({ connectionString: url });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      const a = await reserve(c1, ORG_A, M1, 7, 'salesnav_run:k3');
      const pending = reserve(c2, ORG_A, M1, 7, 'salesnav_run:k3');
      await new Promise((r) => setTimeout(r, 300));
      await c1.query('COMMIT');
      const b = await pending;
      expect([a.rows[0].replayed, b.rows[0].replayed]).toEqual([false, true]);
      expect([a.rows[0].granted, b.rows[0].granted]).toEqual([7, 7]);
    } finally { await Promise.all([c1.end(), c2.end()]); }
    expect(await memberConsumed(M1)).toBe(7);
  });
});

describe('a genuine two-session race on the company count', () => {
  async function race(seed: number): Promise<number[]> {
    await account(ORG_A, M1, 'sales_navigator');
    await account(ORG_A, M2, 'sales_navigator');
    await account(ORG_A, M3, 'sales_navigator');
    await entitlement(ORG_A, 100);
    if (seed > 0) await reserve(db, ORG_A, M3, seed, 'salesnav_run:seed');
    const c1 = new Client({ connectionString: url });
    const c2 = new Client({ connectionString: url });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      const a = await reserve(c1, ORG_A, M1, 1, 'salesnav_run:r1');
      const pending = reserve(c2, ORG_A, M2, 1, 'salesnav_run:r2');
      await new Promise((r) => setTimeout(r, 300));
      await c1.query('COMMIT');
      const b = await pending;
      return [a.rows[0].granted, b.rows[0].granted];
    } finally { await Promise.all([c1.end(), c2.end()]); }
  }
  it('at allowance-1, two members at once -> EXACTLY ONE granted', async () => {
    expect((await race(99)).sort()).toEqual([0, 1]);
    expect(await companyConsumed(ORG_A)).toBe(100);
  });
  it('control: at allowance-2 both are granted', async () => {
    expect(await race(98)).toEqual([1, 1]);
  });
});

describe('audit, ledger, privileges', () => {
  it('every configuration change is audited by the database (who, role, old -> new)', async () => {
    await account(ORG_A, M1, 'sales_navigator', 10);
    await account(ORG_A, M1, 'sales_navigator', 20);
    const rows = (await db.query(`SELECT operation, actor_id, actor_role, old_value->>'daily_allocation' AS o, new_value->>'daily_allocation' AS n
      FROM public.salesnav_allowance_config_audit WHERE config_table = 'salesnav_account_allowance' AND organization_id = $1 ORDER BY id`, [ORG_A])).rows;
    expect(rows.map((r) => `${r.operation}:${r.o}->${r.n}:${r.actor_role}`)).toEqual(['INSERT:null->10:company_admin', 'UPDATE:10->20:company_admin']);
    expect(rows[0].actor_id).toBe(ACTOR);
  });
  it('no client role can execute or read; service_role cannot edit the ledger or write the audit', async () => {
    const roles = ['anon', 'authenticated'];
    for (const r of roles) {
      for (const [obj, priv] of [['public.salesnav_allowance_reservations', 'SELECT'], ['public.salesnav_account_allowance', 'SELECT'], ['public.salesnav_allowance_config_audit', 'SELECT']]) {
        expect((await db.query('SELECT has_table_privilege($1, $2, $3) AS p', [r, obj, priv])).rows[0].p).toBe(false);
      }
      expect((await db.query(`SELECT has_function_privilege($1, 'public.salesnav_allowance_reserve(uuid, text, date, integer, text, text)', 'EXECUTE') AS p`, [r])).rows[0].p).toBe(false);
    }
    for (const [obj, priv, want] of [
      ['public.salesnav_allowance_reservations', 'UPDATE', false], ['public.salesnav_allowance_reservations', 'DELETE', false],
      ['public.salesnav_allowance_config_audit', 'INSERT', false], ['public.salesnav_allowance_config_audit', 'SELECT', true],
      ['public.salesnav_allowance_policy', 'UPDATE', false], ['public.salesnav_company_allowance_usage', 'DELETE', false],
    ] as const) {
      expect([obj, priv, (await db.query("SELECT has_table_privilege('service_role', $1, $2) AS p", [obj, priv])).rows[0].p]).toEqual([obj, priv, want]);
    }
  });
});
