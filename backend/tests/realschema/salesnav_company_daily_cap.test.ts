/**
 * 20270316000040 salesnav_company_daily_cap (section 6.1, owner-approved 2026-12-03), on the real schema:
 * salesnav_consume_member_company_quota consumes the per-member count (074 salesnav_daily_quota) AND the company count
 * (salesnav_company_daily_quota) in ONE transaction, all-or-nothing, only when the company owns the member.
 *  - the STRICTEST of (member cap passed by the caller, company ceiling: setting or default 300, hard max 600) wins;
 *  - two members of one company, or two engines of one member, racing at company cap-1 -> EXACTLY ONE success
 *    (control: at cap-2 both succeed);
 *  - a refusal writes NOTHING to either count;
 *  - the company setting is bounded 1..600 by the database; no client role can execute or read.
 */
import { Client } from 'pg';
import { db, seedTenants, ORG_A, ORG_B } from './setup';

const url = process.env.W6_DB_URL as string;
const DAY = '2026-11-21';
const M1 = 'ACoAAAcdcTest00001';
const M2 = 'ACoAAAcdcTest00002';
const M3 = 'ACoAAAcdcTest00003';

const consume = (c: Client | typeof db, org: string, member: string, n: number, cap = 150) =>
  c.query('SELECT * FROM public.salesnav_consume_member_company_quota($1, $2, $3::date, $4, $5)', [org, member, DAY, n, cap]);

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? 'error'; }
}
const own = (member: string, org: string) =>
  db.query('INSERT INTO public.salesnav_member_owner (member_id, organization_id) VALUES ($1, $2)', [member, org]);
const setCap = (org: string, cap: number) =>
  db.query(`INSERT INTO public.salesnav_company_daily_cap_setting (organization_id, daily_cap) VALUES ($1, $2)
            ON CONFLICT (organization_id) DO UPDATE SET daily_cap = EXCLUDED.daily_cap`, [org, cap]);
const companyConsumed = async (org: string): Promise<number | null> =>
  (await db.query('SELECT consumed FROM public.salesnav_company_daily_quota WHERE organization_id = $1 AND usage_day = $2', [org, DAY])).rows[0]?.consumed ?? null;
const memberConsumed = async (m: string): Promise<number | null> =>
  (await db.query('SELECT consumed FROM public.salesnav_daily_quota WHERE member_id = $1 AND usage_day = $2', [m, DAY])).rows[0]?.consumed ?? null;

beforeAll(async () => { await seedTenants(); });
beforeEach(async () => {
  for (const m of [M1, M2, M3]) await own(m, ORG_A);
});
afterEach(async () => {
  await db.query(`DELETE FROM public.salesnav_daily_quota WHERE member_id LIKE 'ACoAAAcdcTest%'`);
  await db.query(`DELETE FROM public.salesnav_member_owner WHERE member_id LIKE 'ACoAAAcdcTest%'`);
  await db.query('DELETE FROM public.salesnav_company_daily_quota WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
  await db.query('DELETE FROM public.salesnav_company_daily_cap_setting WHERE organization_id IN ($1, $2)', [ORG_A, ORG_B]);
});

describe('one call consumes BOTH counts, all-or-nothing', () => {
  it('a grant adds to the member AND the company count', async () => {
    expect((await consume(db, ORG_A, M1, 25)).rows[0]).toMatchObject({
      granted: 25, consumed: 25, remaining: 125, member_remaining: 125, company_cap: 300, company_consumed: 25, company_remaining: 275,
    });
    expect(await memberConsumed(M1)).toBe(25);
    expect(await companyConsumed(ORG_A)).toBe(25);
  });

  it('three members at 150 each: the default company ceiling 300 stops the third at 0 (3 x 150 = 450 before)', async () => {
    expect((await consume(db, ORG_A, M1, 150)).rows[0]).toMatchObject({ granted: 150 });
    expect((await consume(db, ORG_A, M2, 150)).rows[0]).toMatchObject({ granted: 150, company_remaining: 0 });
    // the scenario exists: M3 has its whole member cap left ...
    expect(await memberConsumed(M3)).toBeNull();
    // ... and is refused by the COMPANY ceiling, consuming nothing anywhere
    expect((await consume(db, ORG_A, M3, 1)).rows[0]).toMatchObject({ granted: 0, remaining: 0, member_remaining: 150, company_remaining: 0 });
    expect(await memberConsumed(M3) ?? 0).toBe(0);
    expect(await companyConsumed(ORG_A)).toBe(300);
  });

  it('control: under the company ceiling the third member is granted', async () => {
    await consume(db, ORG_A, M1, 150);
    await consume(db, ORG_A, M2, 100);
    expect((await consume(db, ORG_A, M3, 50)).rows[0]).toMatchObject({ granted: 50, company_remaining: 0 });
  });

  it('a request above the strictest remaining is refused WHOLE and reports exactly that remaining (the caller retries once)', async () => {
    await consume(db, ORG_A, M1, 150);
    await consume(db, ORG_A, M2, 140);
    expect((await consume(db, ORG_A, M3, 25)).rows[0]).toMatchObject({ granted: 0, remaining: 10, member_remaining: 150, company_remaining: 10 });
    expect(await companyConsumed(ORG_A)).toBe(290);
    expect((await consume(db, ORG_A, M3, 10)).rows[0]).toMatchObject({ granted: 10, remaining: 0 });
  });

  it('the MEMBER the stricter: member at its cap is refused even with company room (per-member limit still applies)', async () => {
    await consume(db, ORG_A, M1, 150);
    expect((await consume(db, ORG_A, M1, 1)).rows[0]).toMatchObject({ granted: 0, remaining: 0, member_remaining: 0, company_remaining: 150 });
    expect(await companyConsumed(ORG_A)).toBe(150);
  });

  it('the per-company count is per company: another company has its own', async () => {
    await own('ACoAAAcdcTest00009', ORG_B);
    try {
      await consume(db, ORG_A, M1, 150); await consume(db, ORG_A, M2, 150);
      expect((await consume(db, ORG_B, 'ACoAAAcdcTest00009', 5)).rows[0]).toMatchObject({ granted: 5, company_remaining: 295 });
    } finally {
      await db.query(`DELETE FROM public.salesnav_daily_quota WHERE member_id = 'ACoAAAcdcTest00009'`);
    }
  });

  it('a NON-OWNER company gets (0, nothing disclosed) and writes nothing to either count', async () => {
    expect((await consume(db, ORG_B, M1, 5)).rows[0]).toMatchObject({ granted: 0, consumed: 0, remaining: 0, company_consumed: 0, company_remaining: 0 });
    expect(await memberConsumed(M1)).toBeNull();
    expect(await companyConsumed(ORG_B)).toBeNull();
  });
});

describe('the company setting: configurable, strictest wins, hard max 600', () => {
  it('a setting BELOW the member cap governs', async () => {
    await setCap(ORG_A, 40);
    expect((await consume(db, ORG_A, M1, 50)).rows[0]).toMatchObject({ granted: 0, remaining: 40, member_remaining: 150, company_cap: 40 });
    expect((await consume(db, ORG_A, M1, 40)).rows[0]).toMatchObject({ granted: 40, remaining: 0 });
  });

  it('a setting ABOVE the default raises only the company ceiling; the member cap still binds', async () => {
    await setCap(ORG_A, 600);
    await consume(db, ORG_A, M1, 150); await consume(db, ORG_A, M2, 150);
    expect((await consume(db, ORG_A, M3, 150)).rows[0]).toMatchObject({ granted: 150, company_cap: 600, company_remaining: 150 });
    expect((await consume(db, ORG_A, M3, 1)).rows[0]).toMatchObject({ granted: 0, member_remaining: 0 });
  });

  it.each([[0], [601], [-1]])('the database refuses a setting of %s (23514)', async (v) => {
    expect(await codeOf(setCap(ORG_A, v))).toBe('23514');
  });

  it('control: 1 and 600 are accepted', async () => {
    expect(await codeOf(setCap(ORG_A, 1))).toBe('ok');
    expect(await codeOf(setCap(ORG_A, 600))).toBe('ok');
  });

  it('the company count itself can never exceed 600 (23514)', async () => {
    expect(await codeOf(db.query('INSERT INTO public.salesnav_company_daily_quota (organization_id, usage_day, consumed) VALUES ($1, $2, 601)', [ORG_A, DAY]))).toBe('23514');
  });
});

describe('a genuine two-session race on the COMPANY count: never past the ceiling', () => {
  // Two DIFFERENT members of one company (two engines / two people) - the member counts never collide, only the company.
  async function race(seedCompany: number): Promise<number[]> {
    await setCap(ORG_A, 100);
    if (seedCompany > 0) await consume(db, ORG_A, M3, seedCompany);
    const c1 = new Client({ connectionString: url });
    const c2 = new Client({ connectionString: url });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      const a = await consume(c1, ORG_A, M1, 1);               // holds the company row lock
      const pending = consume(c2, ORG_A, M2, 1);               // a different member: blocks on the COMPANY row
      await new Promise((r) => setTimeout(r, 300));
      await c1.query('COMMIT');
      const b = await pending;
      return [a.rows[0].granted, b.rows[0].granted];
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
  }

  it('at company cap-1, two members consuming 1 concurrently -> EXACTLY ONE succeeds', async () => {
    expect((await race(99)).sort()).toEqual([0, 1]);
    expect(await companyConsumed(ORG_A)).toBe(100);
  });

  it('control: at company cap-2, both succeed', async () => {
    expect(await race(98)).toEqual([1, 1]);
    expect(await companyConsumed(ORG_A)).toBe(100);
  });

  // Mutation-driven (S2/S6): the race above is also serialised by the final UPDATE's row wait, so it survives dropping
  // a FOR UPDATE. These pin the LOCKED READ itself: another writer holds the row and moves the count to the ceiling
  // while the consume is in flight; the consume must decide on the COMMITTED count (refuse), never on the stale one.
  async function decidesOnCommittedCount(lockSql: string, raiseSql: string, params: unknown[], raise: boolean): Promise<number> {
    await setCap(ORG_A, 100);
    await consume(db, ORG_A, M3, 98);                           // company 98 (of 100)
    await consume(db, ORG_A, M1, 1, 2);                         // M1 at 1 of a member cap of 2; company 99
    const c1 = new Client({ connectionString: url });
    const c2 = new Client({ connectionString: url });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      expect((await c1.query(lockSql, params)).rowCount).toBe(1);   // scenario: the row exists and is locked
      let done = false;
      const pending = consume(c2, ORG_A, M1, 1, 2).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);                                 // it waits for the lock holder
      if (raise) expect((await c1.query(raiseSql, params)).rowCount).toBe(1);
      await c1.query('COMMIT');
      return (await pending).rows[0].granted;
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
  }
  const COMPANY_LOCK = 'SELECT 1 FROM public.salesnav_company_daily_quota WHERE organization_id = $1 AND usage_day = $2 FOR UPDATE';
  const COMPANY_RAISE = 'UPDATE public.salesnav_company_daily_quota SET consumed = 100 WHERE organization_id = $1 AND usage_day = $2';
  const MEMBER_LOCK = 'SELECT 1 FROM public.salesnav_daily_quota WHERE member_id = $1 AND usage_day = $2 FOR UPDATE';
  const MEMBER_RAISE = 'UPDATE public.salesnav_daily_quota SET consumed = 2 WHERE member_id = $1 AND usage_day = $2';

  it('a writer moves the COMPANY count to the ceiling while a consume waits -> the consume is refused', async () => {
    expect(await decidesOnCommittedCount(COMPANY_LOCK, COMPANY_RAISE, [ORG_A, DAY], true)).toBe(0);
    expect(await companyConsumed(ORG_A)).toBe(100);
  });

  it('control: the company lock holder commits without consuming -> the consume is granted', async () => {
    expect(await decidesOnCommittedCount(COMPANY_LOCK, COMPANY_RAISE, [ORG_A, DAY], false)).toBe(1);
    expect(await companyConsumed(ORG_A)).toBe(100);
  });

  it('a writer (e.g. a 074-only caller) moves the MEMBER count to its cap while a consume waits -> refused', async () => {
    expect(await decidesOnCommittedCount(MEMBER_LOCK, MEMBER_RAISE, [M1, DAY], true)).toBe(0);
    expect(await memberConsumed(M1)).toBe(2);
    expect(await companyConsumed(ORG_A)).toBe(99);              // nothing consumed from the company either
  });

  it('control: the member lock holder commits without consuming -> the consume is granted', async () => {
    expect(await decidesOnCommittedCount(MEMBER_LOCK, MEMBER_RAISE, [M1, DAY], false)).toBe(1);
    expect(await memberConsumed(M1)).toBe(2);
  });

  it('control: a lock on ANOTHER company\'s row does not block', async () => {
    await own('ACoAAAcdcTest00009', ORG_B);
    try {
      await consume(db, ORG_B, 'ACoAAAcdcTest00009', 1);
      const c1 = new Client({ connectionString: url });
      await c1.connect();
      try {
        await c1.query('BEGIN');
        await c1.query('SELECT 1 FROM public.salesnav_company_daily_quota WHERE organization_id = $1 FOR UPDATE', [ORG_B]);
        expect((await consume(db, ORG_A, M1, 1)).rows[0]).toMatchObject({ granted: 1 });   // returns without waiting
        await c1.query('COMMIT');
      } finally { await c1.end(); }
    } finally {
      await db.query(`DELETE FROM public.salesnav_daily_quota WHERE member_id = 'ACoAAAcdcTest00009'`);
    }
  });

  it('the very FIRST consume of the day races too (no company row yet): never past the ceiling', async () => {
    await setCap(ORG_A, 1);
    const c1 = new Client({ connectionString: url });
    const c2 = new Client({ connectionString: url });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      const a = await consume(c1, ORG_A, M1, 1);
      const pending = consume(c2, ORG_A, M2, 1);
      await new Promise((r) => setTimeout(r, 300));
      await c1.query('COMMIT');
      const b = await pending;
      expect([a.rows[0].granted, b.rows[0].granted].sort()).toEqual([0, 1]);
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
    expect(await companyConsumed(ORG_A)).toBe(1);
  });
});

describe('arguments and privileges', () => {
  it.each([
    ['member cap above 200', 1, 201],
    ['member cap 0', 1, 0],
    ['count 0', 0, 150],
  ])('%s -> 22023', async (_l, n, cap) => {
    expect(await codeOf(consume(db, ORG_A, M1, n as number, cap as number))).toBe('22023');
  });

  it('control: member cap 200 accepted', async () => {
    expect((await consume(db, ORG_A, M1, 1, 200)).rows[0]).toMatchObject({ granted: 1 });
  });

  it.each(['anon', 'authenticated'])('%s cannot EXECUTE the function or SELECT either table', async (role) => {
    expect((await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount).toBe(1);
    await db.query('BEGIN');
    try {
      await db.query(`SET LOCAL ROLE ${role}`);
      for (const q of [
        () => consume(db, ORG_A, M1, 1),
        () => db.query('SELECT * FROM public.salesnav_company_daily_quota'),
        () => db.query('SELECT * FROM public.salesnav_company_daily_cap_setting'),
      ]) {
        await db.query('SAVEPOINT s');
        expect(await codeOf(q())).toBe('42501');
        await db.query('ROLLBACK TO SAVEPOINT s');
      }
    } finally {
      await db.query('ROLLBACK');
    }
  });
});

describe('L-4: a count row that cannot be read is an EXCEPTION, never a skipped limit (least() ignores NULL)', () => {
  // A BEFORE INSERT trigger that swallows the insert leaves NO row to lock: the locked read returns NULL. Without the
  // guard, least(member_remaining, NULL) = member_remaining and the company count is silently skipped.
  async function withSwallowingTrigger(table: string, body: () => Promise<void>): Promise<void> {
    await db.query('BEGIN');
    try {
      await db.query(`CREATE FUNCTION pg_temp.sncc_swallow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
      await db.query(`CREATE TRIGGER sncc_swallow BEFORE INSERT ON public.${table} FOR EACH ROW EXECUTE FUNCTION pg_temp.sncc_swallow()`);
      await body();
    } finally {
      await db.query('ROLLBACK');
    }
  }

  it('no company row -> the consume RAISES (nothing granted)', async () => {
    await withSwallowingTrigger('salesnav_company_daily_quota', async () => {
      // scenario: the company row really is absent and cannot be created
      expect((await db.query('SELECT count(*)::int n FROM public.salesnav_company_daily_quota WHERE organization_id = $1', [ORG_A])).rows[0].n).toBe(0);
      expect(await codeOf(consume(db, ORG_A, M1, 1))).toBe('P0001');
    });
  });

  it('no member row -> the consume RAISES (nothing granted)', async () => {
    await withSwallowingTrigger('salesnav_daily_quota', async () => {
      expect(await codeOf(consume(db, ORG_A, M1, 1))).toBe('P0001');
    });
  });

  it('control: with the rows creatable, the same consume is granted', async () => {
    await db.query('BEGIN');
    try {
      expect((await consume(db, ORG_A, M1, 1)).rows[0]).toMatchObject({ granted: 1 });
    } finally {
      await db.query('ROLLBACK');
    }
  });
});

describe('M-1: the rollback REFUSES while it would discard company settings or recent usage', () => {
  // The rollback file's own statements, run inside an outer transaction that is ALWAYS rolled back (the shared CI
  // database keeps its objects). BEGIN/COMMIT are stripped; everything else is executed as written.
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const body = (fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/rollbacks/salesnav_company_daily_cap_rollback.sql'), 'utf8') as string)
    .replace(/--[^\n]*/g, '').replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
  const todayUtc = `(now() AT TIME ZONE 'UTC')::date`;
  const exists = async () => (await db.query(`SELECT to_regclass('public.salesnav_company_daily_quota') IS NOT NULL a,
      to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL b,
      to_regprocedure('public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer)') IS NOT NULL c`)).rows[0];

  async function rollbackWith(setup: string[], ack?: string): Promise<{ code: string; message: string; after: Record<string, boolean> }> {
    await db.query('BEGIN');
    try {
      await db.query('DELETE FROM public.salesnav_company_daily_quota');
      await db.query('DELETE FROM public.salesnav_company_daily_cap_setting');
      for (const s of setup) await db.query(s, s.includes('$1') ? [ORG_A] : []);
      if (ack !== undefined) await db.query(`SELECT set_config('omnivyra.sncc_rollback_ack', $1, true)`, [ack]);
      await db.query('SAVEPOINT rb');
      let code = 'ok'; let message = '';
      try { await db.query(body); } catch (e) { code = (e as { code?: string }).code ?? 'error'; message = String((e as Error).message); await db.query('ROLLBACK TO SAVEPOINT rb'); }
      return { code, message, after: await exists() };
    } finally {
      await db.query('ROLLBACK');
    }
  }
  const SETTING = `INSERT INTO public.salesnav_company_daily_cap_setting (organization_id, daily_cap) VALUES ($1, 50)`;
  const usage = (dayExpr: string, n: number) =>
    `INSERT INTO public.salesnav_company_daily_quota (organization_id, usage_day, consumed) VALUES ($1, ${dayExpr}, ${n})`;

  it('a company SETTING exists -> refused, nothing dropped', async () => {
    const r = await rollbackWith([SETTING]);
    expect(r.code).toBe('P0001');
    expect(r.message).toMatch(/sncc_rollback_ack/);
    expect(r.after).toEqual({ a: true, b: true, c: true });
  });

  it("TODAY's (UTC) usage > 0 -> refused", async () => {
    expect((await rollbackWith([usage(todayUtc, 5)])).code).toBe('P0001');
  });

  it("YESTERDAY's (UTC) usage > 0 -> refused", async () => {
    expect((await rollbackWith([usage(`${todayUtc} - 1`, 5)])).code).toBe('P0001');
  });

  it('a WRONG acknowledgement value -> still refused', async () => {
    expect((await rollbackWith([SETTING], 'yes')).code).toBe('P0001');
  });

  // G delta1 N-4: near misses of the ack are refused (exact, case- and space-sensitive)
  it.each([['Discard-company-caps'], ['discard-company-caps '], [' discard-company-caps'], ['DISCARD-COMPANY-CAPS']])(
    'a NEAR-MISS ack %j -> still refused', async (ack) => {
      const r = await rollbackWith([SETTING], ack);
      expect(r.code).toBe('P0001');
      expect(r.after).toEqual({ a: true, b: true, c: true });
    });

  // G delta1 N-1: a consume that commits WHILE the rollback is checking must be seen (the guard locks both tables
  // before counting), never silently dropped with the tables.
  it('a consume in flight when the rollback starts: the rollback WAITS for it, sees it and is refused', async () => {
    const c1 = new Client({ connectionString: url });
    await c1.connect();
    try {
      await c1.query('BEGIN');
      const today = (await c1.query(`SELECT ${todayUtc} AS d`)).rows[0].d;
      expect((await c1.query('SELECT * FROM public.salesnav_consume_member_company_quota($1, $2, $3::date, $4, $5)', [ORG_A, M1, today, 7, 150])).rows[0])
        .toMatchObject({ granted: 7 });                        // scenario: an uncommitted consume of 7 for TODAY
      await db.query('BEGIN');
      try {
        await db.query('SAVEPOINT rb');
        let settled = false;
        const pending = db.query(body).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error').then((c) => { settled = true; return c; });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toBe(false);                           // the guard's LOCK waits for the consume's transaction
        await c1.query('COMMIT');
        expect(await pending).toBe('P0001');                  // and then counts the committed 7
        await db.query('ROLLBACK TO SAVEPOINT rb');
        expect(await exists()).toEqual({ a: true, b: true, c: true });
      } finally {
        await db.query('ROLLBACK');
      }
    } finally {
      await c1.end().catch(() => undefined);
    }
    expect(await companyConsumed(ORG_A)).toBeNull();           // DAY is not today: the 7 is on today's row ...
    expect((await db.query(`SELECT consumed FROM public.salesnav_company_daily_quota WHERE organization_id = $1 AND usage_day = ${todayUtc}`, [ORG_A])).rows[0].consumed).toBe(7);
  });

  it('control: empty tables -> the rollback drops everything', async () => {
    expect(await rollbackWith([])).toMatchObject({ code: 'ok', after: { a: false, b: false, c: false } });
  });

  it('control: only OLD usage (3 days ago) and a zero row today -> the rollback proceeds', async () => {
    expect(await rollbackWith([usage(`${todayUtc} - 3`, 40), usage(todayUtc, 0)])).toMatchObject({ code: 'ok', after: { a: false, b: false, c: false } });
  });

  it("the explicit acknowledgement 'discard-company-caps' -> proceeds despite a setting and today's usage", async () => {
    expect(await rollbackWith([SETTING, usage(todayUtc, 5)], 'discard-company-caps')).toMatchObject({ code: 'ok', after: { a: false, b: false, c: false } });
  });
});
