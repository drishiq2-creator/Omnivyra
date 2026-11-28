/**
 * Agent E task 4 - the extension hand-out (GET /api/extension/commands) is the last point before the browser sends:
 *   1. the PLAN LIMIT is re-checked there with the executor's own enforcement (usageEnforcementService
 *      .checkUsageBeforeExecution, REAL, over filter-applying doubles of the plan / meter tables): a refused row stays
 *      UNCLAIMED (provably unsent); every write handed out in the same poll is projected;
 *   2. a re-pended row (a NEW chainless browser dispatch persisted over a row that still carries an earlier DM chain)
 *      and a user-cancelled row keep NO stale command_chain / index - so the hand-out never emits a stale step.
 * Every refusal has an accepted control. The meter / plan doubles apply organization_id, so a tenant mix-up shows.
 */
type Row = Record<string, any>;
const ORG = 'org-hand';
const ORG_B = 'org-other';

const db: { actions: Row[]; meter: Row[]; assignments: Row[]; plans: Row[]; updates: Row[] } = { actions: [], meter: [], assignments: [], plans: [], updates: [] };

/** One filter-applying PostgREST double over an array (eq / in / is / limit / maybeSingle / update / then). */
function q(rows: () => Row[], onUpdate?: (p: Row) => void) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  let limit = Infinity;
  const b: any = {
    select: () => b,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return b; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return b; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return b; },
    order: () => b,
    limit: (n: number) => { limit = n; return b; },
    update: (p: Row) => { patch = p; onUpdate?.(p); return b; },
    insert: async () => ({ error: null }),
    maybeSingle: async () => {
      const hits = rows().filter((r) => filters.every((f) => f(r)));
      if (hits.length > 1) return { data: null, error: { code: 'PGRST116' } };
      const hit = hits[0];
      if (hit && patch) Object.assign(hit, patch);
      return { data: hit ? { ...hit } : null, error: null };
    },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
      const hits = rows().filter((r) => filters.every((f) => f(r))).slice(0, limit);
      if (patch) for (const h of hits) Object.assign(h, patch);
      return Promise.resolve({ data: hits.map((r) => ({ ...r })), error: null }).then(ok, ko);
    },
  };
  return b;
}
const policy = () => { const b: any = { select: () => b, order: () => b, limit: async () => ({ data: [{ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false, updated_at: '2026-11-01T00:00:00Z', updated_by: null }], error: null }) }; return b; };
const from = (t: string) => {
  if (t === 'community_ai_actions') return q(() => db.actions, (p) => db.updates.push(p));
  if (t === 'community_ai_platform_policy') return policy();
  if (t === 'usage_meter_monthly') return q(() => db.meter);
  if (t === 'organization_plan_assignments') return q(() => db.assignments);
  if (t === 'pricing_plans') return q(() => db.plans);
  return q(() => []);       // extension_sessions heartbeat: best-effort
};

jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session: { userId: 'user-hand', orgId: 'org-hand', hmacNonce: 'nonce' } }),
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
// the plan's limits (the resolver reads several tables of its own); the ENFORCEMENT under test is the real one
jest.mock('../../services/planResolutionService', () => ({
  resolveOrganizationPlanLimits: jest.fn(async (org: string) => ({ plan_key: 'pro', limits: { llm_tokens: null, external_api_calls: null, automation_executions: org === 'org-hand' ? 10 : 1 } })),
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'user-hand' }) }));

import route from '../../../pages/api/extension/commands';
import cancelQueued from '../../../pages/api/engagement/cancel-queued';
import { __resetCommunityAiPlatformPolicyCacheForTests } from '../../services/communityAiPlatformPolicyService';
import { persistExecutionResult as persistLight } from '../../services/communityAiExecutionResultService';

const now = new Date();
const reply = (id: string, over: Row = {}): Row => ({
  id, organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
  action_type: 'reply', target_id: `comment-${id}`, suggested_text: 'Thanks!', created_at: '2026-11-03T10:00:00Z',
  dispatch_lease_id: null, dispatch_lease_expires_at: null, execution_correlation_id: `corr-${id}`,
  command_chain: null, command_chain_index: 0, approved_at: '2026-11-03T09:59:00Z', ...over,
});
const meter = (org: string, used: number) => ({ organization_id: org, year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, automation_executions: used, llm_total_tokens: 0, external_api_calls: 0 });
function plan(enforced = true) {
  db.assignments = [{ organization_id: ORG, plan_id: 'plan-1' }, { organization_id: ORG_B, plan_id: 'plan-1' }];
  db.plans = [{ id: 'plan-1', enforcement_enabled: enforced, allow_overage: false, grace_percent: 0 }];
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
  db.actions = []; db.meter = []; db.updates = []; plan();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the plan limit is re-checked at hand-out (the executor\'s enforcement)', () => {
  it('at the limit (10 of 10): nothing is handed out; both rows stay pending and UNCLAIMED', async () => {
    db.actions = [reply('a'), reply('b')];
    db.meter = [meter(ORG, 10)];
    expect(await poll()).toEqual([]);
    expect(claimed('a') || claimed('b')).toBe(false);
    expect(db.actions.map((r) => r.status)).toEqual(['pending', 'pending']);
  });
  it('one execution left (9 of 10): exactly ONE write is handed out - the second is projected (+2) and refused', async () => {
    db.actions = [reply('a'), reply('b')];
    db.meter = [meter(ORG, 9)];
    const out = await poll();
    expect(out).toHaveLength(1);
    expect(db.actions.filter((r) => r.dispatch_lease_id != null)).toHaveLength(1);
  });
  it('control: enforcement off on the plan -> both are handed out at the limit', async () => {
    plan(false);
    db.actions = [reply('a'), reply('b')];
    db.meter = [meter(ORG, 10)];
    expect((await poll()).map((c) => c.id).sort()).toEqual(['a', 'b']);
  });
  it('tenant isolation: ANOTHER company at its limit does not stop this one (the meter read is org-scoped)', async () => {
    db.actions = [reply('a')];
    db.meter = [meter(ORG_B, 500), meter(ORG, 0)];
    expect((await poll()).map((c) => c.id)).toEqual(['a']);
  });
});

describe('no stale command_chain survives a re-pend or a cancel', () => {
  const staleDm = (over: Row = {}) => reply('dm-1', {
    action_type: 'reply', status: 'failed',
    command_chain: [{ action_type: 'open_thread', payload: { threadUrl: 'x' } }, { action_type: 'continue_thread', payload: { text: 'old text' } }],
    command_chain_index: 1, ...over,
  });
  it('a NEW chainless browser dispatch over a row with an old chain clears it; the hand-out then emits THIS dispatch', async () => {
    db.actions = [staleDm()];
    const out = await persistLight({
      actionId: 'dm-1', organizationId: ORG, correlationId: 'c-2',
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
    const out = await persistRuntime({ actionId: 'dm-1', organizationId: ORG, correlationId: 'c-5', result: { ok: true, status: 'dispatched', execution_mode: 'browser' } });
    expect(out.ok).toBe(true);
    expect(db.actions[0]).toMatchObject({ status: 'pending', command_chain: null, command_chain_index: 0 });
  });
  it('control: a dispatch that CARRIES a chain sets it (index 0) - the chain itself is not lost', async () => {
    db.actions = [staleDm()];
    const chain = [{ action_type: 'open_thread', payload: { threadUrl: 'y' } }, { action_type: 'continue_thread', payload: { text: 'new' } }];
    await persistLight({ actionId: 'dm-1', organizationId: ORG, correlationId: 'c-3', result: { ok: true, status: 'dispatched', execution_mode: 'browser' }, command_chain: chain as never });
    expect(db.actions[0]).toMatchObject({ status: 'pending', command_chain: chain, command_chain_index: 0 });
  });
  it('control: a terminal (failed) persist leaves the row\'s chain as it is (only a re-pend resets it)', async () => {
    db.actions = [staleDm({ status: 'pending' })];
    await persistLight({ actionId: 'dm-1', organizationId: ORG, correlationId: 'c-4', result: { ok: false, status: 'failed', error: 'X' } });
    expect(db.actions[0]).toMatchObject({ status: 'failed', command_chain_index: 1 });
  });
  it('a user cancel (cancel-queued) clears the chain and index of the cancelled row', async () => {
    db.actions = [staleDm({ status: 'pending' })];
    const res: any = { statusCode: 0 };
    res.setHeader = () => res; res.status = (c: number) => { res.statusCode = c; return res; }; res.json = (p: unknown) => { res.body = p; return res; };
    await (cancelQueued as any)({ method: 'POST', body: { organization_id: ORG, action_id: 'dm-1' }, query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(db.actions[0]).toMatchObject({ status: 'failed', command_chain: null, command_chain_index: 0 });
  });
});
