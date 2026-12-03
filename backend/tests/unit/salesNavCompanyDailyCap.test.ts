/**
 * Section 6.1 (owner-approved 2026-12-03): a COMPANY-WIDE daily ceiling for Sales Navigator lead reads, on top of the
 * per-LinkedIn-member cap. Default 300 per UTC day, configurable per company, HARD MAX 600. The STRICTEST applicable
 * limit wins; both are consumed by ONE atomic database call (20270316000040 salesnav_consume_member_company_quota),
 * never read-then-write in Node. Internal ceilings only: they authorise nothing, and a provider restriction (a pause /
 * retry_after) is decided before any reservation and is untouched here.
 *
 * Node side (this file): the reservation path calls the combined function with the member cap; the Node retry uses the
 * STRICTEST remaining the database reports; status shows both remaining counts and never a full cap on a failed read;
 * the migration file, its rollback and its reservation are pinned.
 * Database side (atomicity, the two-member / two-engine race, strictest-wins, the 600 ceiling, privileges):
 * backend/tests/realschema/salesnav_company_daily_cap.test.ts.
 */
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { statusHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import {
  DEFAULT_SALESNAV_COMPANY_DAILY_CAP, MAX_SALESNAV_COMPANY_DAILY_CAP, resolveCompanyDailyCap,
} from '../../services/salesNav/contract';
import * as store from '../../services/salesNav/store';
import { bindSalesNavMember, reserveSalesNavQuota, type SalesNavStoreDeps } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const A = { organizationId: 'org-a', initiatedBy: 'user-a' };
const M1 = 'ACoAAAcoCapTest00001';
const DAY = '2026-11-21';
const NOW = new Date(`${DAY}T12:00:00Z`);
const deps = (db: ReturnType<typeof fakeDb>, extra: Partial<SalesNavStoreDeps> = {}): SalesNavStoreDeps =>
  ({ table: db.table, now: () => NOW, ...extra });
const COMBINED = 'salesnav_consume_member_company_quota';

describe('contract: the company ceiling (default 300, hard max 600)', () => {
  it('constants', () => {
    expect(DEFAULT_SALESNAV_COMPANY_DAILY_CAP).toBe(300);
    expect(MAX_SALESNAV_COMPANY_DAILY_CAP).toBe(600);
  });
  it('a valid company setting is honoured (1..600)', () => {
    for (const v of [1, 100, 300, 450, 600]) expect(resolveCompanyDailyCap(v)).toBe(v);
  });
  it('absent / malformed / above the hard max -> the default 300, never more', () => {
    expect(resolveCompanyDailyCap(600)).toBe(600);   // control: the max itself is honoured
    for (const v of [undefined, null, 0, -1, 601, 5000, 1.5, Number.NaN, 'abc', {}, '']) expect(resolveCompanyDailyCap(v)).toBe(300);
  });
});

describe('reserveSalesNavQuota consumes the member AND company counts in ONE database call', () => {
  async function bound() { const db = fakeDb(); await bindSalesNavMember(A, 'extension', M1, deps(db)); return db; }

  it('calls the combined function with the member cap 150 (the company cap is read by the database itself)', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc })))
      .toEqual({ granted: 25, remaining: 125 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(COMBINED,
      { p_organization_id: 'org-a', p_member_id: M1, p_usage_day: DAY, p_count: 25, p_cap: 150 });
  });

  it('the member-only 074 function is no longer called (it cannot see the company ceiling)', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => ({ data: [{ granted: 1, consumed: 1, remaining: 149 }], error: null, status: 200 }));
    await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 1 }, deps(db, { rpc }));
    expect(rpc.mock.calls.map((c) => (c as unknown[])[0])).not.toContain('salesnav_consume_daily_quota');
  });

  it('company the stricter limit: a refusal with the COMPANY remaining retries once with exactly that', async () => {
    const db = await bound();
    // the member has 150 left, the company only 7: the database reports the strictest (7)
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: [{ granted: 0, consumed: 0, remaining: 7, member_remaining: 150, company_remaining: 7 }], error: null, status: 200 })
      .mockResolvedValueOnce({ data: [{ granted: 7, consumed: 7, remaining: 0, member_remaining: 143, company_remaining: 0 }], error: null, status: 200 });
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc })))
      .toEqual({ granted: 7, remaining: 0 });
    expect((rpc.mock.calls[0] as any[])[0]).toBe(COMBINED);
    expect((rpc.mock.calls[1] as any[])[1].p_count).toBe(7);
  });

  it('control: the company exhausted (remaining 0) -> granted 0, NO retry', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => ({ data: [{ granted: 0, consumed: 10, remaining: 0, member_remaining: 140, company_remaining: 0 }], error: null, status: 200 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc })))
      .toEqual({ granted: 0, remaining: 0 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect((rpc.mock.calls[0] as any[])[0]).toBe(COMBINED);
  });

  it('the combined function missing (migration not applied: 404 / PGRST202) grants 0 - never falls back to the member-only cap', async () => {
    const db = await bound();
    const rpc = jest.fn(async (fn: string) => (fn === COMBINED
      ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 }
      : { data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
    // scenario exists: the combined function IS what is asked for
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc, sleep: async () => {} } as never)))
      .toEqual({ granted: 0, remaining: 0, unavailable: 'quota_function_unavailable' });
    // the miss is CONFIRMED by one retry of the same function (G delta1 N-3) - still never the 074 function
    expect(rpc.mock.calls.map((c) => c[0])).toEqual([COMBINED, COMBINED]);
  });

  // G review I-1: the missing function is told apart from "the limit is reached" (the loop closes the run
  // refused/quota_unreadable instead of pausing it for today's limit).
  it.each([
    ['PGRST202', { code: 'PGRST202', message: 'Could not find the function' }, 404],
    ['42883', { code: '42883', message: 'function does not exist' }, 404],
  ])('a missing function (%s), CONFIRMED by a second miss, is reported as unavailable', async (_l, error, status) => {
    const db = await bound();
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 5 },
      deps(db, { rpc: async () => ({ data: null, error, status }), sleep: async () => {} } as never))).toEqual({ granted: 0, remaining: 0, unavailable: 'quota_function_unavailable' });
  });

  // G delta1 N-3: a TRANSIENT miss (PostgREST's schema cache is stale right after the apply) must not close runs.
  describe('N-3: one miss is confirmed by ONE retry after a short (injectable) delay', () => {
    const MISS = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 };
    it('one miss, then success -> the retry\'s grant is used; NOT unavailable', async () => {
      const db = await bound();
      const sleep = jest.fn(async () => {});
      const rpc = jest.fn()
        .mockResolvedValueOnce(MISS)
        .mockResolvedValueOnce({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 });
      expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc, sleep } as never)))
        .toEqual({ granted: 25, remaining: 125 });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      const ms = (sleep.mock.calls[0] as unknown[])[0] as number;
      expect(ms).toBeGreaterThanOrEqual(500);
      expect(ms).toBeLessThanOrEqual(1000);
    });
    it('two misses -> unavailable (the absence is confirmed)', async () => {
      const db = await bound();
      const sleep = jest.fn(async () => {});
      const rpc = jest.fn(async () => MISS);
      expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc, sleep } as never)))
        .toEqual({ granted: 0, remaining: 0, unavailable: 'quota_function_unavailable' });
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
    });
    it('one miss, then another error -> a plain refusal (granted 0, NOT unavailable: the old pause)', async () => {
      const db = await bound();
      const rpc = jest.fn().mockResolvedValueOnce(MISS).mockResolvedValueOnce({ data: null, error: { code: '57014', message: 't' }, status: 500 });
      expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 }, deps(db, { rpc, sleep: async () => {} } as never)))
        .toEqual({ granted: 0, remaining: 0 });
    });
    it('control: no miss -> no retry, no delay', async () => {
      const db = await bound();
      const sleep = jest.fn(async () => {});
      const rpc = jest.fn(async () => ({ data: [{ granted: 5, consumed: 5, remaining: 145 }], error: null, status: 200 }));
      expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 5 }, deps(db, { rpc, sleep } as never)))
        .toEqual({ granted: 5, remaining: 145 });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['a timeout', { code: '57014', message: 'canceling statement' }, 500],
    ['an exception from the function (L-4 guard)', { code: 'P0001', message: 'x' }, 400],
    ['no code', { message: 'down' }, 500],
  ])('control: %s is a plain refusal (granted 0, NOT "unavailable"), the RPC called EXACTLY once', async (_l, error, status) => {
    const db = await bound();
    // G delta2 T-1: a 57014 can arrive after the consume committed - a retry would charge the cap twice
    const rpc = jest.fn(async () => ({ data: null, error, status }));
    const sleep = jest.fn(async () => {});
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 5 },
      deps(db, { rpc, sleep } as never))).toEqual({ granted: 0, remaining: 0 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('companyQuotaToday: the company count and ceiling, fail-closed', () => {
  const companyQuotaToday = (store as any).companyQuotaToday as (org: string, d: SalesNavStoreDeps) => Promise<unknown>;

  it('is exported', () => { expect(typeof companyQuotaToday).toBe('function'); });

  it('no setting, no usage -> default 300, consumed 0', async () => {
    const db = fakeDb();
    expect(await companyQuotaToday('org-a', deps(db))).toEqual({ consumed: 0, cap: 300 });
  });

  it('a company setting and today\'s usage are read for THIS company and THIS UTC day only', async () => {
    const db = fakeDb();
    db.t.salesnav_company_daily_cap_setting.push({ organization_id: 'org-a', daily_cap: 120 }, { organization_id: 'org-b', daily_cap: 600 });
    db.t.salesnav_company_daily_quota.push(
      { organization_id: 'org-a', usage_day: DAY, consumed: 45 },
      { organization_id: 'org-a', usage_day: '2026-11-20', consumed: 300 },
      { organization_id: 'org-b', usage_day: DAY, consumed: 1 },
    );
    expect(await companyQuotaToday('org-a', deps(db))).toEqual({ consumed: 45, cap: 120 });
  });

  it.each(['salesnav_company_daily_quota', 'salesnav_company_daily_cap_setting'])('%s unreadable -> "unreadable", never the default', async (t) => {
    const db = fakeDb();
    const broken = deps(db, { table: (n: string) => (n === t ? fakeDb({ failTable: n }).table(n) : db.table(n)) });
    expect(await companyQuotaToday('org-a', broken)).toBe('unreadable');
    expect(await companyQuotaToday('org-a', deps(db))).toEqual({ consumed: 0, cap: 300 });   // control
  });

  // G review L-3: a row whose consumed is not an integer is not "0 used" - it is unreadable
  it.each([['a string', 'abc'], ['null', null], ['a numeric string', '45'], ['a fraction', 4.5], ['NaN', Number.NaN]])(
    'a company row with consumed = %s -> "unreadable", never 0', async (_l, v) => {
      const db = fakeDb();
      db.t.salesnav_company_daily_quota.push({ organization_id: 'org-a', usage_day: DAY, consumed: v });
      expect(db.t.salesnav_company_daily_quota).toHaveLength(1);          // scenario: the row IS there
      expect(await companyQuotaToday('org-a', deps(db))).toBe('unreadable');
    });

  it('control: an integer consumed is read; NO row is 0', async () => {
    const db = fakeDb();
    expect(await companyQuotaToday('org-a', deps(db))).toEqual({ consumed: 0, cap: 300 });
    db.t.salesnav_company_daily_quota.push({ organization_id: 'org-a', usage_day: DAY, consumed: 45 });
    expect(await companyQuotaToday('org-a', deps(db))).toEqual({ consumed: 45, cap: 300 });
  });

  it('a malformed setting value (not an integer) -> "unreadable" too, never the default', async () => {
    const db = fakeDb();
    db.t.salesnav_company_daily_cap_setting.push({ organization_id: 'org-a', daily_cap: 'lots' });
    expect(await companyQuotaToday('org-a', deps(db))).toBe('unreadable');
  });
});

describe('POST /status shows BOTH remaining counts; remaining_today is the strictest', () => {
  const USER = 'user-a';
  function call() {
    const res: any = { _status: 0, _json: undefined as any };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    return { req: { method: 'POST', query: {}, body: {} } as any, res };
  }
  async function env(tableOverride?: (db: ReturnType<typeof fakeDb>) => (n: string) => any) {
    const db = fakeDb();
    await bindSalesNavMember(A, 'extension', M1, { table: db.table });
    const d: SalesNavExtensionDeps = {
      auth: async () => ({ session: { userId: USER, orgId: 'org-a', expiresAt: 9e12, hmacNonce: 'n' } }),
      gate: async () => ({ allowed: true, reason: 'cleared' }),
      governance: TPIG_PASS_THROUGH as never,
      legalCleared: () => true,
      store: { table: tableOverride ? tableOverride(db) : db.table, rpc: (async () => ({ data: null, error: null, status: 204 })) as never, now: () => NOW },
      secretFor: () => 'test-only-session-secret',
      now: () => NOW,
    };
    return { db, d };
  }

  it('control: the MEMBER is strictest -> remaining_today is the member remaining', async () => {
    const { db, d } = await env();
    db.t.salesnav_daily_quota.push({ member_id: M1, usage_day: DAY, consumed: 40 });
    db.t.salesnav_company_daily_quota.push({ organization_id: 'org-a', usage_day: DAY, consumed: 100 });
    const { req, res } = call();
    await statusHandler(req, res, d);
    expect(res._json).toMatchObject({ remaining_today: 110, member_remaining_today: 110, company_remaining_today: 200, cap: 150, company_cap: 300 });
  });

  it('the COMPANY is strictest -> remaining_today is the company remaining', async () => {
    const { db, d } = await env();
    db.t.salesnav_daily_quota.push({ member_id: M1, usage_day: DAY, consumed: 40 });
    db.t.salesnav_company_daily_quota.push({ organization_id: 'org-a', usage_day: DAY, consumed: 290 });
    const { req, res } = call();
    await statusHandler(req, res, d);
    expect(res._json).toMatchObject({ remaining_today: 10, member_remaining_today: 110, company_remaining_today: 10, cap: 150, company_cap: 300 });
  });

  it('a company setting below the member cap governs', async () => {
    const { db, d } = await env();
    db.t.salesnav_company_daily_cap_setting.push({ organization_id: 'org-a', daily_cap: 50 });
    const { req, res } = call();
    await statusHandler(req, res, d);
    expect(res._json).toMatchObject({ remaining_today: 50, member_remaining_today: 150, company_remaining_today: 50, company_cap: 50 });
  });

  it('an UNREADABLE company count -> remaining_today null (never the member figure, never a full cap)', async () => {
    const { db, d } = await env((db) => (n: string) => (n === 'salesnav_company_daily_quota' ? fakeDb({ failTable: n }).table(n) : db.table(n)));
    db.t.salesnav_daily_quota.push({ member_id: M1, usage_day: DAY, consumed: 40 });
    const { req, res } = call();
    await statusHandler(req, res, d);
    expect(res._json.bound).toBe(true);                     // scenario: a bound member, so a figure WOULD be shown
    expect(res._json.member_remaining_today).toBe(110);
    expect(res._json.company_remaining_today).toBeNull();
    expect(res._json.remaining_today).toBeNull();
  });
});

describe('20270316000040 salesnav_company_daily_cap: file, rollback, reservation', () => {
  const dir = join(process.cwd(), 'supabase/migrations');
  const FILE = '20270316000040_salesnav_company_daily_cap.sql';
  const RB = join(dir, 'rollbacks/salesnav_company_daily_cap_rollback.sql');
  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  const sql = read(join(dir, FILE)).replace(/--[^\n]*/g, '');

  it('is the only migration at its version', () => {
    expect(readdirSync(dir).filter((f) => f.startsWith('20270316000040'))).toEqual([FILE]);
  });

  it('is additive: the applied 074 objects are not redefined, dropped or altered', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/FUNCTION\s+public\.salesnav_consume_daily_quota\s*\(/i);
    expect(sql).not.toMatch(/(ALTER|DROP)\s+TABLE[^;]*public\.salesnav_daily_quota\b/i);
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|FUNCTION|POLICY|CONSTRAINT)\b/i);
  });

  it('preflight refuses when its objects already exist', () => {
    expect(sql).toMatch(/to_regclass\('public\.salesnav_company_daily_quota'\) IS NOT NULL[\s\S]*RAISE EXCEPTION/);
    expect(sql).toMatch(/to_regclass\('public\.salesnav_company_daily_cap_setting'\) IS NOT NULL/);
    expect(sql).toMatch(/to_regprocedure\('public\.salesnav_consume_member_company_quota\(uuid, text, date, integer, integer\)'\) IS NOT NULL/);
  });

  it('the ceilings are in the database: company cap 1..600, default 300; consumed bounded by 600', () => {
    expect(sql).toMatch(/daily_cap\s+integer\s+NOT NULL[\s\S]*?CHECK \(daily_cap >= 1 AND daily_cap <= 600\)/);
    expect(sql).toMatch(/CHECK \(consumed >= 0 AND consumed <= 600\)/);
    expect(sql).toMatch(/coalesce\(v_company_cap, 300\)/);
  });

  it('RLS on and REVOKE ALL from every client role AND service_role before the grant, for every object', () => {
    for (const t of ['salesnav_company_daily_quota', 'salesnav_company_daily_cap_setting']) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\.${t} ENABLE ROW LEVEL SECURITY`));
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${t} FROM PUBLIC, anon, authenticated, authenticator, service_role;`));
    }
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.salesnav_consume_member_company_quota\(uuid, text, date, integer, integer\) FROM PUBLIC, anon, authenticated, authenticator, service_role;/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.salesnav_consume_member_company_quota\(uuid, text, date, integer, integer\) TO service_role;/);
  });

  it('postconditions check both directions (client roles hold nothing; service_role holds exactly the grant)', () => {
    expect(sql).toMatch(/has_table_privilege\(r, /);
    expect(sql).toMatch(/IS DISTINCT FROM ARRAY\['INSERT', 'SELECT', 'UPDATE'\]/);
  });

  it('a rollback exists under rollbacks/ and drops only this migration\'s objects', () => {
    const rb = read(RB).replace(/--[^\n]*/g, '');
    expect(rb).toMatch(/DROP FUNCTION IF EXISTS public\.salesnav_consume_member_company_quota\(uuid, text, date, integer, integer\)/);
    expect(rb).toMatch(/DROP TABLE IF EXISTS public\.salesnav_company_daily_quota/);
    expect(rb).toMatch(/DROP TABLE IF EXISTS public\.salesnav_company_daily_cap_setting/);
    expect(rb).not.toMatch(/salesnav_consume_daily_quota\(|salesnav_daily_quota\b/);
  });

  it('L-4: a missing company or member row is an EXCEPTION before least() (least ignores NULL)', () => {
    const guard = /IF v_cc IS NULL OR v_mc IS NULL THEN\s+RAISE EXCEPTION/.exec(sql);
    expect(guard).not.toBeNull();
    expect(guard!.index).toBeLessThan(sql.indexOf('v_mr := greatest(0, p_cap - v_mc);'));
  });

  it('I-4: postconditions pin RLS ENABLED and NOT FORCED (as 074) and the policy expressions', () => {
    expect(sql).toMatch(/relforcerowsecurity/);
    expect(sql).toMatch(/row level security must NOT be FORCED/);
    expect(sql).not.toMatch(/FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/v_qual IS DISTINCT FROM/);
  });

  it('L-1: the header documents the rolling-deploy bypass by 074-only callers', () => {
    const raw = read(join(dir, FILE));
    expect(raw).toMatch(/ROLLING DEPLOY/);
    expect(raw).toMatch(/salesnav_consume_daily_quota/);
  });

  it('M-1: the rollback REFUSES while settings or recent usage exist, unless explicitly acknowledged', () => {
    const rb = read(RB).replace(/--[^\n]*/g, '');
    const guard = rb.indexOf("current_setting('omnivyra.sncc_rollback_ack', true)");
    expect(guard).toBeGreaterThan(-1);
    expect(rb).toMatch(/'discard-company-caps'/);
    expect(rb).toMatch(/FROM public\.salesnav_company_daily_cap_setting/);
    expect(rb).toMatch(/consumed > 0/);
    expect(guard).toBeLessThan(rb.indexOf('DROP FUNCTION'));     // the guard runs before anything is dropped
  });

  // G delta1 N-4: the rollback's DATA CHECK is pinned OFFLINE (no database), so removing or weakening it fails here
  // too, not only in the real-schema suite. Each pin is one behaviour of the guard block, read from the file as written.
  describe('N-4: the rollback guard, offline', () => {
    const rb = read(RB).replace(/--[^\n]*/g, '');
    const block = (/DO \$guard\$[\s\S]*?\$guard\$;/.exec(rb) ?? [''])[0];
    const flat = block.replace(/\s+/g, ' ');

    it('the guard block exists and runs before every DROP', () => {
      expect(block.length).toBeGreaterThan(0);
      expect(rb.indexOf('DO $guard$')).toBeLessThan(rb.indexOf('DROP '));
    });

    it('N-1: both tables are LOCKED (ACCESS EXCLUSIVE) before anything is counted, and before the ack short-circuit', () => {
      const lock = flat.search(/LOCK TABLE public\.salesnav_company_daily_cap_setting, public\.salesnav_company_daily_quota IN ACCESS EXCLUSIVE MODE/);
      expect(lock).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(flat.indexOf('count(*)'));
      expect(lock).toBeLessThan(flat.indexOf("current_setting('omnivyra.sncc_rollback_ack', true)"));
      expect(rb).toMatch(/SET LOCAL lock_timeout = '5s';[\s\S]*DO \$guard\$/);   // the wait is bounded
    });

    it('every setting row counts (no filter); recent usage = consumed > 0 for today or yesterday (UTC)', () => {
      expect(flat).toMatch(/SELECT count\(\*\) INTO v_settings FROM public\.salesnav_company_daily_cap_setting;/);
      expect(flat).toMatch(/SELECT count\(\*\) INTO v_recent FROM public\.salesnav_company_daily_quota q WHERE q\.consumed > 0 AND q\.usage_day >= \(now\(\) AT TIME ZONE 'UTC'\)::date - 1;/);
    });

    it('it REFUSES when either count is non-zero', () => {
      expect(flat).toMatch(/IF v_settings > 0 OR v_recent > 0 THEN RAISE EXCEPTION 'SNCC rollback REFUSED/);
    });

    it('the ack is an EXACT, case- and space-sensitive match (no lower/trim/like)', () => {
      expect(flat).toMatch(/IF coalesce\(current_setting\('omnivyra\.sncc_rollback_ack', true\), ''\) = 'discard-company-caps' THEN/);
      expect(flat).not.toMatch(/lower\(|upper\(|btrim\(|trim\(|ILIKE|LIKE/i);
      // a pure re-statement of the comparison, applied to the near misses G named, as a guard on the pin itself
      const exact = (v: string) => v === 'discard-company-caps';
      for (const near of ['Discard-company-caps', 'discard-company-caps ', ' discard-company-caps', 'yes', '']) expect(exact(near)).toBe(false);
      expect(exact('discard-company-caps')).toBe(true);
    });

    it('N-2: the header documents the forms that work when the file is run AS WRITTEN (it runs its own BEGIN)', () => {
      const raw = read(RB);
      expect(raw).toMatch(/SET omnivyra\.sncc_rollback_ack = 'discard-company-caps';/);
      expect(raw).toMatch(/PGOPTIONS='-c omnivyra\.sncc_rollback_ack=discard-company-caps'/);
      expect(raw).not.toMatch(/--\s+SET LOCAL omnivyra\.sncc_rollback_ack/);   // the form that cannot work is gone
    });
  });

  it('the version is reserved in version order, by virality-82', () => {
    const reg = JSON.parse(readFileSync(join(process.cwd(), 'scripts/migrations/version-reservations.json'), 'utf8'));
    const list: Array<{ version: string; owner?: string; slug?: string }> = reg.reservations ?? reg.versions ?? Object.values(reg).find(Array.isArray) as any;
    const mine = list.filter((r) => r.version === '20270316000040');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ slug: 'salesnav_company_daily_cap', owner: expect.stringContaining('virality-82') });
    const versions = list.map((r) => r.version);
    const i = versions.indexOf('20270316000040');
    expect(versions[i - 1] < '20270316000040').toBe(true);
    if (i + 1 < versions.length) expect(versions[i + 1] > '20270316000040').toBe(true);
  });
});
