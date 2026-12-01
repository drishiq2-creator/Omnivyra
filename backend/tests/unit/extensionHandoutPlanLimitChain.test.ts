/**
 * Agent E task 4 - the extension hand-out (GET /api/extension/commands) is the last point before the browser sends:
 *   1. the PLAN LIMIT is decided there by the ENTITLEMENT contract (Agent C 2026-11-29: decideEntitlement, REAL, with
 *      the REAL strict plan read over filter-applying doubles of the plan tables, and the claim functions answered by
 *      makeClaimRegister - the in-memory model of 20270315000040 whose every rule is proven on real PostgreSQL in
 *      realschema/entitlement_usage_meter_claims.test.ts): a refused row stays UNCLAIMED (provably unsent); each
 *      handed-out write holds ONE durable reservation per canonical action, across polls (fifth review, finding 2:
 *      the old `1 + writesHandedOut` projection reset every poll); an unreadable plan or claim store hands out NOTHING
 *      (fail-closed - the old check answered allowed);
 *   2. a re-pended row (a NEW chainless browser dispatch persisted over a row that still carries an earlier DM chain)
 *      and a user-cancelled row keep NO stale command_chain / index - so the hand-out never emits a stale step.
 * Every refusal has an accepted control. The plan doubles apply organization_id, so a tenant mix-up shows.
 */
import { makeClaimRegister } from '../helpers/entitlementDoubles';

type Row = Record<string, any>;
const ORG = '0000000a-0000-4000-8000-00000000a0a0';
const ORG_B = '0000000b-0000-4000-8000-00000000b0b0';
const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b1';
const C = '00000000-0000-4000-8000-0000000000c1';
const DM = '00000000-0000-4000-8000-0000000000d1';

const db: { actions: Row[]; assignments: Row[]; plans: Row[]; limits: Row[]; overrides: Row[]; updates: Row[]; planReadFails: boolean } = {
  actions: [], assignments: [], plans: [], limits: [], overrides: [], updates: [], planReadFails: false,
};
let register = makeClaimRegister();
let claimStoreDown = false;

/** One filter-applying PostgREST double over an array (eq / in / is / limit / maybeSingle / update / then); status 200 like postgrest-js. */
function q(rows: () => Row[], onUpdate?: (p: Row) => void, failing = false) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  let limit = Infinity;
  const fail = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' }, status: 500 };
  const b: any = {
    select: () => b,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return b; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return b; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return b; },
    order: () => b,
    limit: (n: number) => { limit = n; return b; },
    update: (p: Row) => { patch = p; onUpdate?.(p); return b; },
    insert: async () => ({ error: null, status: 201 }),
    maybeSingle: async () => {
      if (failing) return fail;
      const hits = rows().filter((r) => filters.every((f) => f(r)));
      if (hits.length > 1) return { data: null, error: { code: 'PGRST116' }, status: 406 };
      const hit = hits[0];
      if (hit && patch) Object.assign(hit, patch);
      return { data: hit ? { ...hit } : null, error: null, status: 200 };
    },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
      if (failing) return Promise.resolve(fail).then(ok, ko);
      const hits = rows().filter((r) => filters.every((f) => f(r))).slice(0, limit);
      if (patch) for (const h of hits) Object.assign(h, patch);
      return Promise.resolve({ data: hits.map((r) => ({ ...r })), error: null, status: 200 }).then(ok, ko);
    },
  };
  return b;
}
const policy = () => { const b: any = { select: () => b, order: () => b, limit: async () => ({ data: [{ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false, updated_at: '2026-11-01T00:00:00Z', updated_by: null }], error: null }) }; return b; };
const from = (t: string) => {
  if (t === 'community_ai_actions') return q(() => db.actions, (p) => db.updates.push(p));
  if (t === 'community_ai_platform_policy') return policy();
  if (t === 'organization_plan_assignments') return q(() => db.assignments, undefined, db.planReadFails);
  if (t === 'pricing_plans') return q(() => db.plans);
  if (t === 'plan_limits') return q(() => db.limits);
  if (t === 'organization_plan_overrides') return q(() => db.overrides);
  return q(() => []);       // extension_sessions heartbeat: best-effort
};
const rpc = (fn: string, args: Record<string, unknown>) => (claimStoreDown
  ? Promise.resolve({ data: null, error: { code: '08006', message: 'connection failure' }, status: 503 })
  : register.rpc(fn, args));

jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t), rpc: (f: string, a: any) => rpc(f, a) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t), rpc: (f: string, a: any) => rpc(f, a) } }));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session: { userId: 'user-hand', orgId: '0000000a-0000-4000-8000-00000000a0a0', hmacNonce: 'nonce' } }),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/engagementCapabilityMap', () => ({
  CAPABILITY_MAP_VERSION: 'cap-test', resolveEngagementCapability: () => ({ status: 'api_verified' }),
}));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ isCurrentlyDisabled: () => false }));
jest.mock('@/backend/services/extensionCommandSchema', () => ({
  COMMAND_SCHEMA_VERSION: 'schema-test', validateCommandPayload: (_p: string, _a: string, payload: Row) => ({ ok: true, payload }),
}));
jest.mock('@/backend/services/rpaWorker/rpaAccountTier', () => ({ resolveAccountTier: async () => 'business' }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'user-hand' }) }));

import route from '../../../pages/api/extension/commands';
import cancelQueued from '../../../pages/api/engagement/cancel-queued';
import { __resetCommunityAiPlatformPolicyCacheForTests } from '../../services/communityAiPlatformPolicyService';
import { persistExecutionResult as persistLight } from '../../services/communityAiExecutionResultService';

const reply = (id: string, over: Row = {}): Row => ({
  id, organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
  action_type: 'reply', target_id: `comment-${id}`, suggested_text: 'Thanks!', created_at: '2026-11-03T10:00:00Z',
  dispatch_lease_id: null, dispatch_lease_expires_at: null, execution_correlation_id: `corr-${id}`,
  command_chain: null, command_chain_index: 0, approved_at: '2026-11-03T09:59:00Z', ...over,
});
/** ORG's plan: automation_executions `limit` (ORG_B: 1); enforcement on/off. */
function plan(enforced = true, limit = 10) {
  db.assignments = [{ organization_id: ORG, plan_id: 'plan-1' }, { organization_id: ORG_B, plan_id: 'plan-2' }];
  db.plans = [
    { id: 'plan-1', plan_key: 'pro', enforcement_enabled: enforced, allow_overage: false, grace_percent: 0 },
    { id: 'plan-2', plan_key: 'starter', enforcement_enabled: true, allow_overage: false, grace_percent: 0 },
  ];
  db.limits = [{ plan_id: 'plan-1', resource_key: 'automation_executions', limit_value: limit }, { plan_id: 'plan-2', resource_key: 'automation_executions', limit_value: 1 }];
  db.overrides = [];
}
async function poll(): Promise<Row[]> {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (route as any)({ method: 'GET', headers: { 'x-omnivyra-capability-version': 'cap-test' }, query: {}, body: {} }, res);
  return res.body?.commands ?? [];
}
const claimed = (id: string) => db.actions.find((r) => r.id === id)?.dispatch_lease_id != null;

beforeEach(() => {
  __resetCommunityAiPlatformPolicyCacheForTests();
  db.actions = []; db.updates = []; db.planReadFails = false; plan();
  register = makeClaimRegister(); claimStoreDown = false;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the plan limit is decided at hand-out (ENTITLEMENT: one durable reservation per canonical action)', () => {
  it('at the limit (10 of 10): nothing is handed out; both rows stay pending and UNCLAIMED', async () => {
    db.actions = [reply(A), reply(B)];
    register.setMetered(ORG, 10);
    expect(await poll()).toEqual([]);
    expect(claimed(A) || claimed(B)).toBe(false);
    expect(db.actions.map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(register.claims).toEqual([]);
  });
  it('one execution left (9 of 10): exactly ONE write is handed out - the second finds the first reservation and is refused', async () => {
    db.actions = [reply(A), reply(B)];
    register.setMetered(ORG, 9);
    const out = await poll();
    expect(out).toHaveLength(1);
    expect(db.actions.filter((r) => r.dispatch_lease_id != null)).toHaveLength(1);
    expect(register.claims.map((c) => c.state)).toEqual(['reserved']);
  });
  it('control: enforcement off on the plan -> both are handed out at the limit (each still holds its claim)', async () => {
    plan(false);
    db.actions = [reply(A), reply(B)];
    register.setMetered(ORG, 10);
    expect((await poll()).map((c) => c.id).sort()).toEqual([A, B]);
    expect(register.claims).toHaveLength(2);
  });
  it('tenant isolation: ANOTHER company at its limit does not stop this one (the claim and meter are org-scoped)', async () => {
    db.actions = [reply(A)];
    register.setMetered(ORG_B, 500);
    expect((await poll()).map((c) => c.id)).toEqual([A]);
  });
  it('FIFTH REVIEW FINDING 2: under a limit of 2, a THIRD write is not handed out on a later poll (reservations persist across polls)', async () => {
    plan(true, 2);
    db.actions = [reply(A), reply(B)];
    expect((await poll()).map((c) => c.id).sort()).toEqual([A, B]);
    db.actions.push(reply(C));
    expect(await poll()).toEqual([]);
    expect(claimed(C)).toBe(false);
    expect(await poll()).toEqual([]); // and on every later poll
    expect(register.claims.filter((c) => c.state === 'reserved')).toHaveLength(2);
  });
  it('control: under a limit of 3 the third write IS handed out on the later poll', async () => {
    plan(true, 3);
    db.actions = [reply(A), reply(B)];
    await poll();
    db.actions.push(reply(C));
    expect((await poll()).map((c) => c.id)).toEqual([C]);
  });
  it('a released reservation (the write proven not sent) frees its unit for the next write', async () => {
    plan(true, 1);
    db.actions = [reply(A), reply(B)];
    expect(await poll()).toHaveLength(1);
    const first = db.actions.find((r) => r.dispatch_lease_id != null)!;
    // the extension reports a definite failure: the terminal write settles the claim (release)
    await persistLight({ actionId: first.id, organizationId: ORG, correlationId: 'c-f', result: { ok: false, status: 'failed', error: 'COMPOSER_NOT_FOUND', execution_mode: 'browser' } });
    expect(register.claims.find((c) => c.key.endsWith(first.id))!.state).toBe('released');
    expect((await poll()).map((c) => c.id)).toEqual([first.id === A ? B : A]);
  });
  it('FAIL-CLOSED: an unreadable plan hands out nothing (the old check answered allowed)', async () => {
    db.actions = [reply(A)];
    db.planReadFails = true;
    expect(await poll()).toEqual([]);
    expect(claimed(A)).toBe(false);
    db.planReadFails = false; // control
    expect((await poll()).map((c) => c.id)).toEqual([A]);
  });
  it('FAIL-CLOSED: a claim store that does not answer hands out nothing', async () => {
    db.actions = [reply(A)];
    claimStoreDown = true;
    expect(await poll()).toEqual([]);
    expect(claimed(A)).toBe(false);
    claimStoreDown = false; // control
    expect((await poll()).map((c) => c.id)).toEqual([A]);
  });
});

describe('no stale command_chain survives a re-pend or a cancel', () => {
  const staleDm = (over: Row = {}) => reply(DM, {
    action_type: 'reply', status: 'failed',
    command_chain: [{ action_type: 'open_thread', payload: { threadUrl: 'x' } }, { action_type: 'continue_thread', payload: { text: 'old text' } }],
    command_chain_index: 1, ...over,
  });
  it('a NEW chainless browser dispatch over a row with an old chain clears it; the hand-out then emits THIS dispatch', async () => {
    db.actions = [staleDm()];
    const out = await persistLight({
      actionId: DM, organizationId: ORG, correlationId: 'c-2',
      result: { ok: true, status: 'dispatched', execution_mode: 'browser', response: { source: 'executor' } },
    });
    expect(out.ok).toBe(true);
    expect(db.actions[0]).toMatchObject({ status: 'pending', command_chain: null, command_chain_index: 0 });
    const cmds = await poll();
    expect(cmds.map((c) => c.action)).toEqual(['reply_comment']);
    expect(cmds[0].payload).not.toMatchObject({ text: 'old text' });
  });
  it('the executor runtime persist (the copy runExecution uses) clears it the same way', async () => {
    db.actions = [staleDm()];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { persistExecutionResult: persistRuntime } = require('../../services/communityAiActionExecutorRuntime');
    const out = await persistRuntime({ actionId: DM, organizationId: ORG, correlationId: 'c-5', result: { ok: true, status: 'dispatched', execution_mode: 'browser' } });
    expect(out.ok).toBe(true);
    expect(db.actions[0]).toMatchObject({ status: 'pending', command_chain: null, command_chain_index: 0 });
  });
  it('control: a dispatch that CARRIES a chain sets it (index 0) - the chain itself is not lost', async () => {
    db.actions = [staleDm()];
    const chain = [{ action_type: 'open_thread', payload: { threadUrl: 'y' } }, { action_type: 'continue_thread', payload: { text: 'new' } }];
    await persistLight({ actionId: DM, organizationId: ORG, correlationId: 'c-3', result: { ok: true, status: 'dispatched', execution_mode: 'browser' }, command_chain: chain as never });
    expect(db.actions[0]).toMatchObject({ status: 'pending', command_chain: chain, command_chain_index: 0 });
  });
  it('control: a terminal (failed) persist leaves the row\'s chain as it is (only a re-pend resets it)', async () => {
    db.actions = [staleDm({ status: 'pending' })];
    await persistLight({ actionId: DM, organizationId: ORG, correlationId: 'c-4', result: { ok: false, status: 'failed', error: 'X' } });
    expect(db.actions[0]).toMatchObject({ status: 'failed', command_chain_index: 1 });
  });
  it('a user cancel (cancel-queued) clears the chain and index of the cancelled row', async () => {
    db.actions = [staleDm({ status: 'pending' })];
    const res: any = { statusCode: 0 };
    res.setHeader = () => res; res.status = (c: number) => { res.statusCode = c; return res; }; res.json = (p: unknown) => { res.body = p; return res; };
    await (cancelQueued as any)({ method: 'POST', body: { organization_id: ORG, action_id: DM }, query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(db.actions[0]).toMatchObject({ status: 'failed', command_chain: null, command_chain_index: 0 });
  });
});

describe('W-9 at hand-out: an unreadable contact-governance store leaves the row unclaimed (re-offered), a suppression is terminal', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const gate = require('../../services/communityAiContactGovernanceGate').checkCommunityActionContactGovernance as jest.Mock;
  const allowed = async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 });
  beforeEach(() => { gate.mockReset(); gate.mockImplementation(allowed); });
  afterAll(() => { gate.mockReset(); gate.mockImplementation(allowed); });
  it('UNAVAILABLE: nothing handed out, the row stays pending + unclaimed (no terminal write); the next poll hands it out ONCE', async () => {
    db.actions = [reply(A)];
    gate.mockResolvedValueOnce({ allowed: false, code: 'CONTACT_GOVERNANCE_UNAVAILABLE', reason: 'suppression_store_unreadable' });
    expect(await poll()).toEqual([]);
    expect(db.actions[0]).toMatchObject({ status: 'pending', dispatch_lease_id: null });
    expect(db.updates.filter((u) => u.status && u.status !== 'pending')).toEqual([]);
    expect((await poll()).map((c) => c.id)).toEqual([A]);
    expect(await poll()).toEqual([]); // claimed: never re-offered
  });
  it('CONTROL: a real suppression terminalizes the row as skipped CONTACT_SUPPRESSED and it is never offered', async () => {
    db.actions = [reply(A)];
    gate.mockResolvedValueOnce({ allowed: false, code: 'CONTACT_SUPPRESSED', reason: 'suppressed', store: 'contact_suppressions', identifierKind: 'linkedin' });
    expect(await poll()).toEqual([]);
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'CONTACT_SUPPRESSED' });
    expect(await poll()).toEqual([]);
  });
});
