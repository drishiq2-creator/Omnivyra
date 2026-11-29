/**
 * Test doubles for the ENTITLEMENT contract (backend/services/entitlement/entitlementDecision.ts, Agent C 2026-11-29).
 *
 * 1. allowAllEntitlementModule() - for suites where plan entitlement is NOT under test. It is the exact successor of
 *    the `checkUsageBeforeExecution: async () => ({ allowed: true })` mock those suites carried: decideEntitlement
 *    answers 'allowed' and every settle is a recorded no-op. Pure helpers stay REAL (jest.requireActual) except
 *    communityActionRequestKey, which accepts any non-empty id because these suites use readable ids ('a1'), not
 *    uuids. The calls are recorded in `entitlementCalls` so a suite can still assert what was asked.
 *      jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
 *
 * 2. makeClaimRegister() - an in-memory MODEL of usage_claim_reserve / usage_claim_settle (20270315000040), for
 *    route-level suites that exercise the real decideEntitlement. Every rule it encodes is proven against the real
 *    SQL in backend/tests/realschema/entitlement_usage_meter_claims.test.ts (same-key idempotency, used + outstanding
 *    + 1 <= allowed_until, released -> reserved, consume once from any non-consumed state, consumed is final,
 *    hold_unknown counts but is not metered, units 0 records nothing and (QA m-2) refuses at used + outstanding >= allowed_until, settle reports prior_state). It answers PostgREST-shaped
 *    { data: [row], error: null, status: 200 }.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export const entitlementCalls: { decide: any[]; settle: any[] } = { decide: [], settle: [] };

export function allowAllEntitlementModule() {
  const actual = jest.requireActual('../../services/entitlement/entitlementDecision');
  const settled = { status: 'settled', transitioned: false, claim: null };
  return {
    ...actual,
    communityActionRequestKey: (id: unknown) => (typeof id === 'string' && id.trim() ? `community_ai_action:${id.trim()}` : null),
    decideEntitlement: jest.fn(async (input: any) => {
      entitlementCalls.decide.push(input);
      return {
        decision: 'allowed', requestKey: input.requestKey, claim: input.units === 1 ? 'reserved' : null,
        newlyReserved: input.units === 1, limit: null, used: 0, outstanding: 0, periodEnd: '2099-01-01T00:00:00.000Z',
      };
    }),
    decideSalesNavRunEntitlement: jest.fn(async (input: any) => {
      entitlementCalls.decide.push({ ...input, units: 0 });
      return { decision: 'allowed', requestKey: `salesnav_run:${input.runId}`, claim: null, newlyReserved: false, limit: null, used: 0, outstanding: 0, periodEnd: '2099-01-01T00:00:00.000Z' };
    }),
    settleEntitlement: jest.fn(async (input: any) => { entitlementCalls.settle.push(input); return settled; }),
    settleCommunityAction: jest.fn(async (input: any) => { entitlementCalls.settle.push(input); return input?.outcome ? settled : { status: 'not_terminal' }; }),
    settleCommunityActionFromStoredRow: jest.fn(async (input: any) => { entitlementCalls.settle.push({ ...input, fromStoredRow: true }); return settled; }),
    runEntitlementSettlementSweep: jest.fn(async () => ({ ok: true, scanned: 0, consumed: 0, released: 0, held: 0, open: 0, errors: 0 })),
  };
}

type Claim = { org: string; key: string; state: 'reserved' | 'held' | 'consumed' | 'released'; y: number; m: number };

export function makeClaimRegister(now: () => Date = () => new Date()) {
  const claims: Claim[] = [];
  const meter = new Map<string, number>(); // `${org}|${y}|${m}` -> automation_executions
  const period = () => ({ y: now().getUTCFullYear(), m: now().getUTCMonth() + 1 });
  const mkey = (org: string, y: number, m: number) => `${org}|${y}|${m}`;
  const find = (org: string, key: string) => claims.find((c) => c.org === org && c.key === key);
  const ok = (row: Record<string, unknown>) => ({ data: [row], error: null, status: 200 });

  function reserve(a: Record<string, any>) {
    const { y, m } = period();
    const used = meter.get(mkey(a.p_organization_id, y, m)) ?? 0;
    const out = claims.filter((c) => c.org === a.p_organization_id && c.y === y && c.m === m && (c.state === 'reserved' || c.state === 'held')).length;
    const limit: number | null = a.p_allowed_until;
    const base = { used, outstanding: out, period_year: y, period_month: m };
    if (a.p_units === 0) {
      return ok({ decision: limit == null || used + out + 1 <= limit ? 'allowed' : 'quota_exceeded', claim_state: null, newly_reserved: false, ...base });
    }
    const c = find(a.p_organization_id, a.p_request_key);
    if (c && c.state !== 'released') return ok({ decision: 'allowed', claim_state: c.state, newly_reserved: false, ...base });
    if (limit != null && used + out + 1 > limit) return ok({ decision: 'quota_exceeded', claim_state: c?.state ?? null, newly_reserved: false, ...base });
    if (c) Object.assign(c, { state: 'reserved', y, m });
    else claims.push({ org: a.p_organization_id, key: a.p_request_key, state: 'reserved', y, m });
    return ok({ decision: 'allowed', claim_state: 'reserved', newly_reserved: true, ...base, outstanding: out + 1 });
  }

  function settle(a: Record<string, any>) {
    const c = find(a.p_organization_id, a.p_request_key);
    const { y, m } = c ? { y: c.y, m: c.m } : period();
    const prior = c?.state ?? null;
    const row = (status: string, transitioned: boolean, claim_state: string | null) =>
      ok({ status, transitioned, claim_state, prior_state: prior, period_year: y, period_month: m });
    if (a.p_outcome === 'consume') {
      if (c?.state === 'consumed') return row('already', false, 'consumed');
      if (c) c.state = 'consumed';
      else claims.push({ org: a.p_organization_id, key: a.p_request_key, state: 'consumed', y, m });
      meter.set(mkey(a.p_organization_id, y, m), (meter.get(mkey(a.p_organization_id, y, m)) ?? 0) + 1);
      return row('settled', true, 'consumed');
    }
    if (a.p_outcome === 'release') {
      if (c && (c.state === 'reserved' || c.state === 'held')) { c.state = 'released'; return row('settled', true, 'released'); }
      return row(c ? 'already' : 'none', false, c?.state ?? null);
    }
    if (!c) { claims.push({ org: a.p_organization_id, key: a.p_request_key, state: 'held', y, m }); return row('settled', true, 'held'); }
    if (c.state === 'reserved') { c.state = 'held'; return row('settled', true, 'held'); }
    return row('already', false, c.state);
  }

  return {
    claims,
    /** automation_executions metered for an org in the current period. */
    metered: (org: string) => { const { y, m } = period(); return meter.get(mkey(org, y, m)) ?? 0; },
    setMetered: (org: string, n: number) => { const { y, m } = period(); meter.set(mkey(org, y, m), n); },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'usage_claim_reserve') return reserve(args);
      if (fn === 'usage_claim_settle') return settle(args);
      return { data: null, error: { code: 'PGRST202', message: `function ${fn} not found` }, status: 404 };
    },
  };
}
