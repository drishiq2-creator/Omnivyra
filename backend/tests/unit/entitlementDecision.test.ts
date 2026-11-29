/**
 * ENTITLEMENT (Agent C, 2026-11-29) - decideEntitlement / settleEntitlement / the strict plan read / the row
 * settlement mapping / the sweep, with injected doubles (no module mocks: the code under test is all real).
 *
 * FAIL-CLOSED: every way a read or the claim RPC can fail to answer is 'unavailable' - each refusal is paired with the
 * accepted control that differs only in the failure. A successful read with no plan / enforcement off / overage keeps
 * today's meaning (allowed, unlimited - the claim is still recorded).
 */
import {
  decideEntitlement,
  decideSalesNavRunEntitlement,
  settleEntitlement,
  settleCommunityAction,
  settleCommunityActionFromStoredRow,
  settlementForCommunityActionRow,
  settlementForExecutionResult,
  communityActionRequestKey,
  salesNavRunRequestKey,
  runEntitlementSettlementSweep,
  allowedUntilFor,
  UNAVAILABLE_MESSAGE,
} from '../../services/entitlement/entitlementDecision';
import { resolveOrganizationPlanLimitsStrict } from '../../services/planResolutionService';
import { makeClaimRegister } from '../helpers/entitlementDoubles';

jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { logUsageEvent } = require('../../services/usageLedgerService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { logAuditEvent } = require('../../services/auditLoggingService');

type Row = Record<string, any>;
const ORG = '0000000a-0000-4000-8000-00000000a0a0';
const ACT = '00000000-0000-4000-8000-0000000000a1';
const KEY = `community_ai_action:${ACT}`;
const NOW = new Date('2026-11-29T12:00:00Z');

const plan = (limit: number | null, over: Row = {}) => async () => ({
  ok: true as const, plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: limit },
  enforcement: { enforcement_enabled: true, allow_overage: false, grace_percent: 0, ...over },
});
const decide = (deps: Row, units: 0 | 1 = 1, requestKey = KEY) =>
  decideEntitlement({ organizationId: ORG, resource: 'automation_executions', requestKey, units }, { now: () => NOW, timeoutMs: 50, ...deps } as any);

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (logUsageEvent as jest.Mock).mockClear();
  (logAuditEvent as jest.Mock).mockClear();
});
afterEach(() => jest.restoreAllMocks());

describe('canonical keys', () => {
  it('a uuid becomes the canonical key (lower-cased); anything else is null', () => {
    expect(communityActionRequestKey(ACT.toUpperCase())).toBe(KEY);
    expect(salesNavRunRequestKey(ACT)).toBe(`salesnav_run:${ACT}`);
    expect(communityActionRequestKey('a1')).toBeNull();
    expect(communityActionRequestKey(undefined)).toBeNull();
  });
});

describe('decideEntitlement - fail-closed', () => {
  it('control: a readable plan under its limit is allowed (one reservation)', async () => {
    const reg = makeClaimRegister(() => NOW);
    expect(await decide({ rpc: reg.rpc, plan: plan(5) })).toMatchObject({ decision: 'allowed', claim: 'reserved', newlyReserved: true, limit: 5 });
  });
  it.each([
    ['the plan read fails', { plan: async () => ({ ok: false, reason: 'assignment_unreadable' }) }, 'plan_unreadable'],
    ['the plan read throws', { plan: async () => { throw new Error('down'); } }, 'threw'],
    ['the plan read never answers', { plan: () => new Promise(() => undefined) }, 'timeout'],
  ])('%s -> unavailable', async (_n, deps, reason) => {
    const reg = makeClaimRegister(() => NOW);
    const d = await decide({ rpc: reg.rpc, ...deps });
    expect(d).toMatchObject({ decision: 'unavailable', reason, code: 'ENTITLEMENT_UNAVAILABLE', message: UNAVAILABLE_MESSAGE });
    expect(reg.claims).toEqual([]);
  });
  const row = { decision: 'allowed', claim_state: 'reserved', newly_reserved: true, used: 0, outstanding: 1, period_year: 2026, period_month: 11 };
  it.each([
    ['an RPC error', { data: null, error: { code: '08006', message: 'x' }, status: 503 }, 'claim_store_unreadable'],
    ['a blank 404 (postgrest-js: status 204, error null)', { data: null, error: null, status: 204 }, 'unexpected_answer'],
    ['no row', { data: [], error: null, status: 200 }, 'unexpected_answer'],
    ['two rows', { data: [row, row], error: null, status: 200 }, 'unexpected_answer'],
    ['a garbled count', { data: [{ ...row, used: 'many' }], error: null, status: 200 }, 'unexpected_answer'],
    ['an unknown decision', { data: [{ ...row, decision: 'maybe' }], error: null, status: 200 }, 'unexpected_answer'],
    ['allowed without a live claim', { data: [{ ...row, claim_state: 'released' }], error: null, status: 200 }, 'unexpected_answer'],
  ])('%s -> unavailable', async (_n, answer, reason) => {
    expect(await decide({ rpc: async () => answer, plan: plan(5) })).toMatchObject({ decision: 'unavailable', reason });
  });
  it('control: the same well-formed row is allowed', async () => {
    expect(await decide({ rpc: async () => ({ data: [row], error: null, status: 200 }), plan: plan(5) })).toMatchObject({ decision: 'allowed' });
  });
  it('an RPC that throws or never answers -> unavailable', async () => {
    expect(await decide({ rpc: () => { throw new Error('x'); }, plan: plan(5) })).toMatchObject({ decision: 'unavailable', reason: 'threw' });
    expect(await decide({ rpc: () => new Promise(() => undefined), plan: plan(5) })).toMatchObject({ decision: 'unavailable', reason: 'timeout' });
  });
  it('an invalid org / key / units / resource never reaches the store', async () => {
    const rpc = jest.fn();
    const deps = { rpc, plan: plan(5) } as any;
    expect((await decideEntitlement({ organizationId: 'org-1', resource: 'automation_executions', requestKey: KEY, units: 1 }, deps)).decision).toBe('unavailable');
    expect((await decideEntitlement({ organizationId: ORG, resource: 'automation_executions', requestKey: 'community_ai_action:a1', units: 1 }, deps)).decision).toBe('unavailable');
    expect((await decideEntitlement({ organizationId: ORG, resource: 'automation_executions', requestKey: KEY, units: 2 as any }, deps)).decision).toBe('unavailable');
    expect((await decideEntitlement({ organizationId: ORG, resource: 'llm_tokens' as any, requestKey: KEY, units: 1 }, deps)).decision).toBe('unavailable');
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('decideEntitlement - limits', () => {
  it('quota_exceeded at the limit, with a customer-actionable message; the same key stays allowed', async () => {
    const reg = makeClaimRegister(() => NOW);
    reg.setMetered(ORG, 4);
    expect((await decide({ rpc: reg.rpc, plan: plan(5) })).decision).toBe('allowed');
    const d = await decide({ rpc: reg.rpc, plan: plan(5) }, 1, `community_ai_action:${'00000000-0000-4000-8000-0000000000b1'}`);
    expect(d).toMatchObject({ decision: 'quota_exceeded', code: 'PLAN_LIMIT_EXCEEDED', limit: 5, used: 4, outstanding: 1, allowedUntil: 5 });
    expect((d as any).message).toBe("Your plan's monthly automation allowance is used up (4 of 5). Nothing was sent. Upgrade your plan or wait until 2026-12-01 when it resets.");
    expect(await decide({ rpc: reg.rpc, plan: plan(5) })).toMatchObject({ decision: 'allowed', newlyReserved: false });
  });
  it('grace percent widens the limit exactly as before (limit * (1 + grace/100))', async () => {
    const reg = makeClaimRegister(() => NOW);
    reg.setMetered(ORG, 10);
    expect((await decide({ rpc: reg.rpc, plan: plan(10, { grace_percent: 10 }) })).decision).toBe('allowed');
    expect((await decide({ rpc: reg.rpc, plan: plan(10, { grace_percent: 0 }) }, 1, `community_ai_action:${'00000000-0000-4000-8000-0000000000b1'}`)).decision).toBe('quota_exceeded');
  });
  it.each([
    ['no plan', { ok: true, plan_key: null, limits: { llm_tokens: null, external_api_calls: null, automation_executions: null }, enforcement: null }],
    ['no limit', { ok: true, plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: null }, enforcement: { enforcement_enabled: true, allow_overage: false, grace_percent: 0 } }],
    ['enforcement off', { ok: true, plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: 1 }, enforcement: { enforcement_enabled: false, allow_overage: false, grace_percent: 0 } }],
    ['overage allowed', { ok: true, plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: 1 }, enforcement: { enforcement_enabled: true, allow_overage: true, grace_percent: 0 } }],
  ])('%s keeps today\'s meaning: unlimited (allowed_until null), claim still recorded', async (_n, p) => {
    expect(allowedUntilFor(p as any, 'automation_executions').allowedUntil).toBeNull();
    const reg = makeClaimRegister(() => NOW);
    reg.setMetered(ORG, 999);
    expect((await decide({ rpc: reg.rpc, plan: async () => p })).decision).toBe('allowed');
    expect(reg.claims).toHaveLength(1);
  });
  it('Sales Navigator runs claim units 0: nothing recorded, still fail-closed', async () => {
    const reg = makeClaimRegister(() => NOW);
    const RUN = '00000000-0000-4000-8000-0000000000e1';
    expect(await decideSalesNavRunEntitlement({ organizationId: ORG, runId: RUN }, { rpc: reg.rpc, plan: plan(5), now: () => NOW } as any))
      .toMatchObject({ decision: 'allowed', claim: null, newlyReserved: false });
    expect(reg.claims).toEqual([]);
    expect((await decideSalesNavRunEntitlement({ organizationId: ORG, runId: RUN }, { rpc: async () => ({ data: null, error: { message: 'x' }, status: 500 }), plan: plan(5) } as any)).decision).toBe('unavailable');
    expect((await decideSalesNavRunEntitlement({ organizationId: ORG, runId: 'run-1' }, { rpc: reg.rpc, plan: plan(5) } as any)).decision).toBe('unavailable');
  });
});

describe('settlement', () => {
  it('consume meters exactly once; NO cost-less usage_events call (the ledger refuses it with a critical anomaly)', async () => {
    const reg = makeClaimRegister(() => NOW);
    await decide({ rpc: reg.rpc, plan: plan(5) });
    const first = await settleCommunityAction({ organizationId: ORG, actionId: ACT, outcome: 'consume', usage: { platform: 'linkedin', action_type: 'reply' } }, { rpc: reg.rpc });
    const second = await settleCommunityAction({ organizationId: ORG, actionId: ACT, outcome: 'consume' }, { rpc: reg.rpc });
    expect(first).toMatchObject({ status: 'settled', transitioned: true });
    expect(second).toMatchObject({ status: 'already', transitioned: false });
    expect(reg.metered(ORG)).toBe(1);
    expect(logUsageEvent).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled(); // reserved -> consumed is no anomaly
  });
  it('F40-3: a consume of a RELEASED claim meters once AND raises an audit anomaly + error log naming the key', async () => {
    const reg = makeClaimRegister(() => NOW);
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await decide({ rpc: reg.rpc, plan: plan(5) });
    await settleCommunityAction({ organizationId: ORG, actionId: ACT, outcome: 'release' }, { rpc: reg.rpc });
    const late = await settleCommunityAction({ organizationId: ORG, actionId: ACT, outcome: 'consume' }, { rpc: reg.rpc });
    expect(late).toMatchObject({ status: 'settled', transitioned: true, claim: 'consumed', prior: 'released' });
    expect(reg.metered(ORG)).toBe(1);
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect((logAuditEvent as jest.Mock).mock.calls[0][0]).toMatchObject({
      table: 'usage_meter_claims', companyId: ORG, metadata: { anomaly: 'consumed_after_release', request_key: KEY, action_id: ACT },
    });
    expect(errors).toHaveBeenCalledWith('ENTITLEMENT_CONSUMED_AFTER_RELEASE', { organization_id: ORG, request_key: KEY });
    // a duplicate consume raises nothing more
    await settleCommunityAction({ organizationId: ORG, actionId: ACT, outcome: 'consume' }, { rpc: reg.rpc });
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(reg.metered(ORG)).toBe(1);
  });
  it('a settle that cannot reach the store is unavailable and never throws (the claim keeps counting)', async () => {
    expect(await settleEntitlement({ organizationId: ORG, resource: 'automation_executions', requestKey: KEY, outcome: 'consume' },
      { rpc: () => { throw new Error('x'); } })).toMatchObject({ status: 'unavailable' });
    expect(await settleEntitlement({ organizationId: ORG, resource: 'automation_executions', requestKey: KEY, outcome: 'consume' },
      { rpc: async () => ({ data: null, error: null, status: 204 }) })).toMatchObject({ status: 'unavailable', reason: 'unexpected_answer' });
    expect(logUsageEvent).not.toHaveBeenCalled();
  });
  it.each([
    ['pending (still queued)', { status: 'pending' }, null],
    ['approved', { status: 'approved' }, null],
    ['executed', { status: 'executed' }, 'consume'],
    ['sent unverified', { status: 'skipped', skip_reason: 'SENT_UNVERIFIED' }, 'consume'],
    ['outcome unknown', { status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' }, 'hold_unknown'],
    ['definite failure', { status: 'failed', execution_result: { source: 'extension', error: 'COMPOSER_NOT_FOUND' } }, 'release'],
    ['legacy uncertain extension failure', { status: 'failed', execution_result: { source: 'extension', response: { error_code: 'TIMEOUT' } } }, 'hold_unknown'],
    ['never claimed (recovery)', { status: 'skipped', skip_reason: null, execution_result: { never_claimed: true } }, 'release'],
    ['operator: not sent', { status: 'failed', execution_result: { source: 'operator_resolution' } }, 'release'],
    ['operator: not sent, then a late SUCCESS', { status: 'failed', execution_result: { source: 'operator_resolution', late_extension_results: [{ reported_status: 'success' }] } }, 'consume'],
  ])('row %s -> %p', (_n, row, outcome) => {
    expect(settlementForCommunityActionRow(row)).toBe(outcome);
  });
  it.each([
    ['dispatched', { status: 'dispatched' }, null],
    ['executed', { status: 'executed' }, 'consume'],
    ['sent_unverified', { status: 'sent_unverified' }, 'consume'],
    ['failed', { status: 'failed', error: 'X' }, 'release'],
    ['blocked', { status: 'blocked' }, 'release'],
    ['unknown', { status: 'skipped', reason: 'OUTCOME_UNKNOWN' }, 'hold_unknown'],
  ])('result %s -> %p', (_n, result, outcome) => {
    expect(settlementForExecutionResult(result)).toBe(outcome);
  });
});

/** filter-applying table double with postgrest-js statuses. */
function tableOver(rows: Record<string, Row[]>, failing: string[] = []) {
  return (name: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let lim = Infinity;
    const fail = { data: null, error: { message: 'down' }, status: 500 };
    const hits = () => (rows[name] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, lim).map((r) => ({ ...r }));
    const b: any = {
      select: () => b,
      eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return b; },
      in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return b; },
      lt: (k: string, v: string) => { filters.push((r) => String(r[k]) < v); return b; },
      order: () => b,
      limit: (n: number) => { lim = n; return b; },
      maybeSingle: async () => {
        if (failing.includes(name)) return fail;
        const h = hits();
        return h.length > 1 ? { data: null, error: { code: 'PGRST116' }, status: 406 } : { data: h[0] ?? null, error: null, status: 200 };
      },
      then: (ok: any, ko: any) => Promise.resolve(failing.includes(name) ? fail : { data: hits(), error: null, status: 200 }).then(ok, ko),
    };
    return b;
  };
}

describe('settleCommunityActionFromStoredRow + the sweep (settle from the WORK ROW)', () => {
  const B = '00000000-0000-4000-8000-0000000000b1';
  const Cc = '00000000-0000-4000-8000-0000000000c1';
  it('settles terminal rows (consume / release / hold), leaves queued work counted; inert when the register is unreadable', async () => {
    const reg = makeClaimRegister(() => NOW);
    for (const id of [ACT, B, Cc]) await decide({ rpc: reg.rpc, plan: plan(null) }, 1, `community_ai_action:${id}`);
    const old = '2026-11-29T11:00:00.000Z';
    const tables = {
      usage_meter_claims: reg.claims.map((c) => ({ organization_id: c.org, request_key: c.key, state: c.state, reserved_at: old })),
      community_ai_actions: [
        { id: ACT, organization_id: ORG, status: 'executed', platform: 'linkedin', action_type: 'reply' },
        { id: B, organization_id: ORG, status: 'failed', execution_result: { source: 'extension', error: 'COMPOSER_NOT_FOUND' } },
        { id: Cc, organization_id: ORG, status: 'pending' },
      ],
    };
    const out = await runEntitlementSettlementSweep({}, { rpc: reg.rpc, table: tableOver(tables), now: () => NOW });
    expect(out).toMatchObject({ ok: true, scanned: 3, consumed: 1, released: 1, open: 1, errors: 0 });
    expect(reg.metered(ORG)).toBe(1);
    // re-running settles nothing twice
    tables.usage_meter_claims = reg.claims.filter((c) => c.state === 'reserved' || c.state === 'held').map((c) => ({ organization_id: c.org, request_key: c.key, state: c.state, reserved_at: old }));
    expect(await runEntitlementSettlementSweep({}, { rpc: reg.rpc, table: tableOver(tables), now: () => NOW })).toMatchObject({ scanned: 1, consumed: 0, open: 1 });
    expect(reg.metered(ORG)).toBe(1);
    // before 0040 is applied the read fails: nothing is done
    expect(await runEntitlementSettlementSweep({}, { rpc: reg.rpc, table: tableOver(tables, ['usage_meter_claims']) })).toMatchObject({ ok: false, scanned: 0 });
  });
  it('the work row is read org-scoped; an unreadable row settles nothing', async () => {
    const reg = makeClaimRegister(() => NOW);
    const rows = { community_ai_actions: [{ id: ACT, organization_id: 'someone-else', status: 'executed' }] };
    expect(await settleCommunityActionFromStoredRow({ organizationId: ORG, actionId: ACT }, { rpc: reg.rpc, table: tableOver(rows) })).toEqual({ status: 'row_absent' });
    expect(await settleCommunityActionFromStoredRow({ organizationId: ORG, actionId: ACT }, { rpc: reg.rpc, table: tableOver(rows, ['community_ai_actions']) })).toEqual({ status: 'row_unreadable' });
    expect(reg.metered(ORG)).toBe(0);
  });
});

describe('resolveOrganizationPlanLimitsStrict', () => {
  const base = () => ({
    organization_plan_assignments: [{ organization_id: ORG, plan_id: 'p1' }],
    pricing_plans: [{ id: 'p1', plan_key: 'pro', enforcement_enabled: true, allow_overage: false, grace_percent: 5 }],
    plan_limits: [{ plan_id: 'p1', resource_key: 'automation_executions', limit_value: 100 }],
    organization_plan_overrides: [{ organization_id: ORG, resource_key: 'automation_executions', monthly_limit: 7 }],
  });
  it('control: readable -> override > plan, flags carried', async () => {
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from: tableOver(base()) })).toEqual({
      ok: true, plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: 7 },
      enforcement: { enforcement_enabled: true, allow_overage: false, grace_percent: 5 },
    });
  });
  it('no assignment (a SUCCESSFUL empty read) = no plan', async () => {
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from: tableOver({ ...base(), organization_plan_assignments: [] }) }))
      .toMatchObject({ ok: true, plan_key: null, enforcement: null });
  });
  it.each([
    ['organization_plan_assignments', 'assignment_unreadable'],
    ['pricing_plans', 'plan_unreadable'],
    ['plan_limits', 'limits_unreadable'],
    ['organization_plan_overrides', 'overrides_unreadable'],
  ])('a failing %s read -> %s (the legacy resolver would say "no plan")', async (t, reason) => {
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from: tableOver(base(), [t]) })).toEqual({ ok: false, reason });
  });
  it('an assignment naming a missing plan, or a garbled limit, is not "no plan"', async () => {
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from: tableOver({ ...base(), pricing_plans: [] }) })).toEqual({ ok: false, reason: 'plan_unreadable' });
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from: tableOver({ ...base(), plan_limits: [{ plan_id: 'p1', resource_key: 'automation_executions', limit_value: 'lots' }] }) }))
      .toEqual({ ok: false, reason: 'limits_unreadable' });
  });
  it('a blank 404 (status 204, error null) is not an answer', async () => {
    const from = (t: string) => {
      const b: any = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: null, error: null, status: t === 'organization_plan_assignments' ? 204 : 200 }) };
      return b;
    };
    expect(await resolveOrganizationPlanLimitsStrict(ORG, { from })).toEqual({ ok: false, reason: 'assignment_unreadable' });
  });
});
