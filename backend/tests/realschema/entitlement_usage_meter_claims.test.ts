/**
 * Agent C - 20270315000040 usage_meter_claims on REAL PostgreSQL (ENTITLEMENT.md).
 *
 *   - CONCURRENCY: N separate sessions reserving at once for one org can never exceed allowed_until (the org-month
 *     meter row lock serialises them); the same canonical key from N sessions reserves exactly once;
 *   - EXACTLY-ONCE METERING: a consume settled N times concurrently (duplicate / late reports) adds ONE to
 *     usage_meter_monthly.automation_executions, through the EXISTING increment_usage_meter;
 *   - COMPLETED WORK IS NEVER LOST: a late consume after a release still meters once; a release / hold after a consume
 *     changes nothing; a held (unknown) claim counts but is not metered until resolved;
 *   - check-only (units 0) records nothing; NULL allowed_until is unlimited but still recorded;
 *   - the JS decision (decideEntitlement / settleEntitlement) over the real functions: allowed -> quota_exceeded at the
 *     limit, and an RPC error is 'unavailable' (fail-closed control);
 *   - grants: authenticated / anon cannot execute or read; service_role can execute and only SELECT.
 *
 * Every row is written under a fresh random org id (these functions COMMIT on their own, so inRollback() cannot
 * scope them) and deleted afterwards.
 */
import { Client } from 'pg';
import { randomUUID } from 'crypto';
import { db } from './setup';
import { decideEntitlement, settleEntitlement, type EntitlementDeps } from '../../services/entitlement/entitlementDecision';

const url = process.env.W6_DB_URL as string;
const orgs: string[] = [];
const newOrg = () => { const o = randomUUID(); orgs.push(o); return o; };
const key = () => `community_ai_action:${randomUUID()}`;

async function sessions(n: number): Promise<Client[]> {
  const cs = Array.from({ length: n }, () => new Client({ connectionString: url }));
  await Promise.all(cs.map((c) => c.connect()));
  return cs;
}
const end = (cs: Client[]) => Promise.all(cs.map((c) => c.end().catch(() => undefined)));

const reserve = (c: Client | typeof db, org: string, k: string, units: 0 | 1, allowedUntil: number | null) =>
  c.query('SELECT * FROM public.usage_claim_reserve($1, $2, $3, $4, $5)', [org, 'automation_executions', k, units, allowedUntil])
    .then((r) => r.rows[0]);
const settle = (c: Client | typeof db, org: string, k: string, outcome: string) =>
  c.query('SELECT * FROM public.usage_claim_settle($1, $2, $3, $4)', [org, 'automation_executions', k, outcome]).then((r) => r.rows[0]);
const meter = async (org: string): Promise<number> => {
  const { rows } = await db.query(
    `SELECT coalesce(sum(automation_executions), 0)::int AS n FROM public.usage_meter_monthly WHERE organization_id = $1`, [org]);
  return rows[0].n;
};
const claims = async (org: string) => (await db.query(
  'SELECT request_key, state FROM public.usage_meter_claims WHERE organization_id = $1 ORDER BY request_key', [org])).rows;

// own session: the harness's afterAll (setup.ts) may already have closed `db`
afterAll(async () => {
  if (!orgs.length) return;
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('DELETE FROM public.usage_meter_claims WHERE organization_id = ANY($1::uuid[])', [orgs]);
    await c.query('DELETE FROM public.usage_meter_monthly WHERE organization_id = ANY($1::uuid[])', [orgs]);
  } finally { await c.end(); }
});

describe('usage_claim_reserve - concurrency (separate sessions)', () => {
  it('12 sessions reserving distinct requests at once never exceed allowed_until 5', async () => {
    const org = newOrg();
    const cs = await sessions(12);
    try {
      const rows = await Promise.all(cs.map((c) => reserve(c, org, key(), 1, 5)));
      expect(rows.filter((r) => r.decision === 'allowed')).toHaveLength(5);
      expect(rows.filter((r) => r.decision === 'quota_exceeded')).toHaveLength(7);
      expect(rows.filter((r) => r.newly_reserved)).toHaveLength(5);
    } finally { await end(cs); }
    expect((await claims(org)).every((c) => c.state === 'reserved')).toBe(true);
    expect(await claims(org)).toHaveLength(5);
    expect(await meter(org)).toBe(0); // a reservation is not usage
  });

  it('control: with allowed_until 12 all 12 are admitted (the refusal above is the limit, not a failure)', async () => {
    const org = newOrg();
    const cs = await sessions(12);
    try {
      const rows = await Promise.all(cs.map((c) => reserve(c, org, key(), 1, 12)));
      expect(rows.filter((r) => r.decision === 'allowed')).toHaveLength(12);
    } finally { await end(cs); }
  });

  it('the SAME canonical key from 8 sessions reserves exactly once (no duplicate reservation)', async () => {
    const org = newOrg();
    const k = key();
    const cs = await sessions(8);
    try {
      const rows = await Promise.all(cs.map((c) => reserve(c, org, k, 1, 3)));
      expect(rows.every((r) => r.decision === 'allowed')).toBe(true);
      expect(rows.filter((r) => r.newly_reserved)).toHaveLength(1);
    } finally { await end(cs); }
    expect(await claims(org)).toEqual([{ request_key: k, state: 'reserved' }]);
  });

  it('used + outstanding both count: 2 consumed + 1 held + 1 reserved leave no room under 4', async () => {
    const org = newOrg();
    const [a, b, c, d] = [key(), key(), key(), key()];
    for (const k of [a, b, c, d]) expect((await reserve(db, org, k, 1, 4)).decision).toBe('allowed');
    await settle(db, org, a, 'consume');
    await settle(db, org, b, 'consume');
    await settle(db, org, c, 'hold_unknown');
    const r = await reserve(db, org, key(), 1, 4);
    expect(r).toMatchObject({ decision: 'quota_exceeded', used: '2', outstanding: '2' });
    // control: releasing the reserved one makes room for exactly one
    await settle(db, org, d, 'release');
    expect((await reserve(db, org, key(), 1, 4)).decision).toBe('allowed');
    expect((await reserve(db, org, key(), 1, 4)).decision).toBe('quota_exceeded');
  });
});

describe('usage_claim_settle - exactly once, completed work never lost', () => {
  it('a consume settled by 10 sessions at once (duplicate / late reports) meters exactly ONE', async () => {
    const org = newOrg();
    const k = key();
    await reserve(db, org, k, 1, null);
    const cs = await sessions(10);
    try {
      const rows = await Promise.all(cs.map((c) => settle(c, org, k, 'consume')));
      expect(rows.filter((r) => r.transitioned)).toHaveLength(1);
      expect(rows.filter((r) => r.status === 'already')).toHaveLength(9);
    } finally { await end(cs); }
    expect(await meter(org)).toBe(1);
    expect(await claims(org)).toEqual([{ request_key: k, state: 'consumed' }]);
  });

  it('a late consume AFTER a release still meters once; release / hold after consume change nothing', async () => {
    const org = newOrg();
    const k = key();
    await reserve(db, org, k, 1, 10);
    expect(await settle(db, org, k, 'release')).toMatchObject({ status: 'settled', claim_state: 'released' });
    // F40-3: the late consume reports prior_state 'released' so the caller raises the anomaly
    expect(await settle(db, org, k, 'consume')).toMatchObject({ status: 'settled', transitioned: true, claim_state: 'consumed', prior_state: 'released' });
    expect(await settle(db, org, k, 'release')).toMatchObject({ status: 'already', transitioned: false, claim_state: 'consumed' });
    expect(await settle(db, org, k, 'hold_unknown')).toMatchObject({ status: 'already', claim_state: 'consumed' });
    expect(await settle(db, org, k, 'consume')).toMatchObject({ status: 'already' });
    expect(await meter(org)).toBe(1);
    // and a re-reserve of a consumed request is allowed without a new unit
    expect(await reserve(db, org, k, 1, 0)).toMatchObject({ decision: 'allowed', claim_state: 'consumed', newly_reserved: false });
  });

  it('held (unknown) counts but is not metered; the operator\'s "executed" consumes once', async () => {
    const org = newOrg();
    const k = key();
    await reserve(db, org, k, 1, 10);
    expect(await settle(db, org, k, 'hold_unknown')).toMatchObject({ claim_state: 'held', prior_state: 'reserved' });
    expect(await meter(org)).toBe(0);
    expect((await reserve(db, org, key(), 1, 10)).outstanding).toBe('2'); // the held one + this new reservation
    await settle(db, org, k, 'consume');
    expect(await meter(org)).toBe(1);
  });

  it('a consume with NO prior reservation (dispatched before the register existed) meters once', async () => {
    const org = newOrg();
    const k = key();
    expect(await settle(db, org, k, 'consume')).toMatchObject({ status: 'settled', transitioned: true });
    expect(await settle(db, org, k, 'consume')).toMatchObject({ status: 'already' });
    expect(await meter(org)).toBe(1);
    expect(await settle(db, org, key(), 'release')).toMatchObject({ status: 'none', transitioned: false });
  });

  it('a claim reserved in an earlier month is metered into THAT month', async () => {
    const org = newOrg();
    const k = key();
    await db.query(`INSERT INTO public.usage_meter_claims (organization_id, resource_key, request_key, state, period_year, period_month)
                    VALUES ($1, 'automation_executions', $2, 'reserved', 2026, 10)`, [org, k]);
    await settle(db, org, k, 'consume');
    const { rows } = await db.query(`SELECT year, month, automation_executions::int AS n FROM public.usage_meter_monthly
                                      WHERE organization_id = $1 AND automation_executions > 0`, [org]);
    expect(rows).toEqual([{ year: 2026, month: 10, n: 1 }]);
  });

  it('a re-reserve of a released request in the current month is reserved again (a new attempt of unsent work)', async () => {
    const org = newOrg();
    const k = key();
    await reserve(db, org, k, 1, 10);
    await settle(db, org, k, 'release');
    expect(await reserve(db, org, k, 1, 10)).toMatchObject({ decision: 'allowed', claim_state: 'reserved', newly_reserved: true });
  });
});

describe('usage_claim_reserve - check-only and unlimited', () => {
  it('units 0 records nothing; QA m-2: it refuses once the quota is EXHAUSTED (used + outstanding >= allowance)', async () => {
    const org = newOrg();
    expect(await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 1)).toMatchObject({ decision: 'allowed', claim_state: null });
    expect(await claims(org)).toEqual([]);
    await reserve(db, org, key(), 1, 1);
    // AT the allowance (0 used + 1 outstanding = 1): exhausted - new work is refused (it was allowed before m-2)
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 1)).decision).toBe('quota_exceeded');
    await settle(db, org, key(), 'consume'); // unreserved consume: now 1 used + 1 reserved > 1
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 1)).decision).toBe('quota_exceeded');
    expect((await claims(org)).filter((c: any) => String(c.request_key).startsWith('salesnav_run:'))).toEqual([]); // check-only recorded nothing
  });
  it('QA m-2 boundary, both sides: units 0 allowed at allowance - 1, refused at the allowance; units 1 unchanged', async () => {
    const org = newOrg();
    for (let i = 0; i < 2; i++) expect((await reserve(db, org, key(), 1, 3)).decision).toBe('allowed'); // 2 outstanding
    // one below the allowance (2 < 3): a check-only question is allowed - and a units-1 reserve still fits
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 3)).decision).toBe('allowed');
    expect((await reserve(db, org, key(), 1, 3)).decision).toBe('allowed'); // 3 outstanding = the allowance
    // AT the allowance: both refuse (units 1: 3 + 1 > 3, unchanged; units 0: exhausted)
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 3)).decision).toBe('quota_exceeded');
    expect((await reserve(db, org, key(), 1, 3)).decision).toBe('quota_exceeded');
    // CONTROL: no limit (NULL) -> check-only allowed at any count; a fractional grace allowance (3.5) behaves as 3
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, null)).decision).toBe('allowed');
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 3.5)).decision).toBe('quota_exceeded');
    expect((await reserve(db, org, `salesnav_run:${randomUUID()}`, 0, 4)).decision).toBe('allowed');
  });

  it('NULL allowed_until = unlimited, still recorded (exactly-once metering for overage / no-plan orgs)', async () => {
    const org = newOrg();
    for (let i = 0; i < 3; i++) expect((await reserve(db, org, key(), 1, null)).decision).toBe('allowed');
    expect(await claims(org)).toHaveLength(3);
  });

  it.each([
    ['bad resource', ['00000000-0000-4000-8000-000000000001', 'llm_tokens', `community_ai_action:${randomUUID()}`, 1, null]],
    ['bad key', ['00000000-0000-4000-8000-000000000001', 'automation_executions', 'community_ai_action:not-a-uuid', 1, null]],
    ['bad units', ['00000000-0000-4000-8000-000000000001', 'automation_executions', `community_ai_action:${randomUUID()}`, 2, null]],
    ['negative limit', ['00000000-0000-4000-8000-000000000001', 'automation_executions', `community_ai_action:${randomUUID()}`, 1, -1]],
  ])('refuses %s with 22023', async (_n, args) => {
    await expect(db.query('SELECT * FROM public.usage_claim_reserve($1, $2, $3, $4, $5)', args as unknown[]))
      .rejects.toMatchObject({ code: '22023' });
  });
});

describe('the JS decision over the real functions', () => {
  // PostgREST-shaped rpc over a real session: 200 + rows, or 400 + error (what postgrest-js returns for a raised error).
  const rpcOver = (c: Client | typeof db): EntitlementDeps['rpc'] => async (fn, args) => {
    const names = Object.keys(args);
    try {
      const r = await c.query(`SELECT * FROM public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')})`, names.map((n) => args[n]));
      return { data: r.rows, error: null, status: 200 };
    } catch (e: any) {
      return { data: null, error: { code: e.code, message: e.message }, status: 400 };
    }
  };
  const plan = (limit: number) => async () => ({
    ok: true as const, plan_key: 'starter', limits: { llm_tokens: null, external_api_calls: null, automation_executions: limit },
    enforcement: { enforcement_enabled: true, allow_overage: false, grace_percent: 0 },
  });

  it('allowed up to the limit, then quota_exceeded with a customer message; a consume meters once', async () => {
    const org = newOrg();
    const deps = { rpc: rpcOver(db), plan: plan(2) };
    const k1 = key(); const k2 = key();
    expect((await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k1, units: 1 }, deps)).decision).toBe('allowed');
    expect((await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k2, units: 1 }, deps)).decision).toBe('allowed');
    const third = await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 }, deps);
    expect(third).toMatchObject({ decision: 'quota_exceeded', code: 'PLAN_LIMIT_EXCEEDED', limit: 2, used: 0, outstanding: 2 });
    expect((third as any).message).toMatch(/Nothing was sent/);
    // the same key again is still allowed (no second unit)
    expect((await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k1, units: 1 }, deps)))
      .toMatchObject({ decision: 'allowed', newlyReserved: false });
    expect(await settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k1, outcome: 'consume' }, deps))
      .toMatchObject({ status: 'settled', transitioned: true, claim: 'consumed' });
    expect(await settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k1, outcome: 'consume' }, deps))
      .toMatchObject({ status: 'already', transitioned: false });
    expect(await meter(org)).toBe(1);
  });

  it('fail-closed: the function refusing (here: the role cannot execute it) is unavailable, never allowed', async () => {
    const org = newOrg();
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('SET ROLE authenticated');
      const d = await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 },
        { rpc: rpcOver(c), plan: plan(100) });
      expect(d).toMatchObject({ decision: 'unavailable', reason: 'claim_store_unreadable' });
      // control: the same call as service_role is allowed
      await c.query('RESET ROLE'); await c.query('SET ROLE service_role');
      expect((await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 },
        { rpc: rpcOver(c), plan: plan(100) })).decision).toBe('allowed');
    } finally { await c.end(); }
  });
});

describe('grants (20270315000040)', () => {
  it.each([['anon'], ['authenticated']])('%s can neither execute the functions nor read the register', async (role) => {
    const { rows } = await db.query(`SELECT
        has_function_privilege($1, 'public.usage_claim_reserve(uuid,text,text,integer,numeric)', 'EXECUTE') AS r,
        has_function_privilege($1, 'public.usage_claim_settle(uuid,text,text,text)', 'EXECUTE') AS s,
        has_table_privilege($1, 'public.usage_meter_claims', 'SELECT') AS sel,
        has_table_privilege($1, 'public.usage_meter_claims', 'INSERT') AS ins`, [role]);
    expect(rows[0]).toEqual({ r: false, s: false, sel: false, ins: false });
  });
  it('service_role executes both and only READS the register (writes go through the functions)', async () => {
    const { rows } = await db.query(`SELECT
        has_function_privilege('service_role', 'public.usage_claim_reserve(uuid,text,text,integer,numeric)', 'EXECUTE') AS r,
        has_function_privilege('service_role', 'public.usage_claim_settle(uuid,text,text,text)', 'EXECUTE') AS s,
        has_table_privilege('service_role', 'public.usage_meter_claims', 'SELECT') AS sel,
        has_table_privilege('service_role', 'public.usage_meter_claims', 'INSERT') AS ins,
        has_table_privilege('service_role', 'public.usage_meter_claims', 'UPDATE') AS upd`);
    expect(rows[0]).toEqual({ r: true, s: true, sel: true, ins: false, upd: false });
  });
});
