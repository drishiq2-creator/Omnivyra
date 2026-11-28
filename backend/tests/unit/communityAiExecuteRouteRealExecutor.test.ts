/**
 * Manual execute route driven through the REAL executor (executeAction ->
 * runExecution -> persistExecutionResult) over a table double that enforces
 * Production's community_ai_actions_status_check (23514) and the
 * (organization_id, idempotency_key) unique index (23505).
 *
 * Only the edges are stubbed: policy value, contact governance, usage
 * enforcement, notifications/logs. Mode 'manual' (the simulation lane) so no
 * provider is involved; its result (sent_unverified) is persisted by the real
 * mapping as skipped/SENT_UNVERIFIED.
 *
 * Covers the real shapes of: a normal run; a deduplicated persist (S-4/L-2);
 * a persist that fails because the lease was taken from under the run (S-2:
 * lease-guarded terminal write, persist_error); a throw before the send
 * boundary (S-5: 503, row claimable) and after it (quarantined).
 */

type Row = Record<string, any>;

const PROD_STATUSES = new Set(['pending', 'approved', 'executed', 'failed', 'skipped']);
const db = { actions: [] as Row[], refused: [] as Row[] };

function actionsTable() {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  let insertRow: Row | null = null;
  const run = async (single: boolean) => {
    await Promise.resolve();
    if (insertRow) { db.actions.push({ ...insertRow }); return { data: null, error: null }; }
    const hits = db.actions.filter((r) => filters.every((f) => f(r)));
    if (patch) {
      if ('status' in patch && !PROD_STATUSES.has(patch.status)) {
        db.refused.push(patch);
        return { data: null, error: { code: '23514', message: 'violates check constraint "community_ai_actions_status_check"' } };
      }
      const key = patch.idempotency_key;
      if (key && hits.length && db.actions.some((r) => r !== hits[0] && r.organization_id === hits[0].organization_id && r.idempotency_key === key)) {
        return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      }
      for (const h of hits) Object.assign(h, patch);
    }
    const out = hits.map((r) => ({ ...r }));
    return single ? { data: out[0] ?? null, error: null } : { data: out, error: null };
  };
  const q: any = {
    select: () => q,
    insert: (r: Row) => { insertRow = r; return q; },
    update: (p: Row) => { patch = { ...p }; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    gte: () => q,
    maybeSingle: () => run(true),
    single: () => run(true),
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => run(false).then(ok, ko),
  };
  return q;
}
function otherTable() {
  const q: any = {};
  for (const m of ['select', 'insert', 'update', 'upsert', 'eq', 'is', 'in', 'gte', 'lte', 'order', 'limit']) q[m] = () => q;
  q.maybeSingle = async () => ({ data: null, error: null });
  q.single = async () => ({ data: null, error: null });
  q.then = (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko);
  return q;
}
const from = (t: string) => (t === 'community_ai_actions' ? actionsTable() : otherTable());

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t), rpc: async () => ({ data: null, error: null }) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => from(t) }));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
const usage = { impl: async (): Promise<any> => ({ allowed: true }) };
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => usage.impl()) }));
// ENTITLEMENT (Agent C 2026-11-29): the executor decides through entitlementDecision. `usage.impl` stays this suite's
// seam at the plan check: {allowed:true} -> 'allowed', {allowed:false} -> 'quota_exceeded', a throw stays a throw
// before the send boundary (the real decideEntitlement never throws; the seam simulates any pre-boundary throw).
jest.mock('../../services/entitlement/entitlementDecision', () => {
  const m = require('../helpers/entitlementDoubles').allowAllEntitlementModule();
  return {
    ...m,
    decideEntitlement: jest.fn(async (i: any) => {
      const u = await usage.impl();
      return u && u.allowed === false
        ? { decision: 'quota_exceeded', requestKey: i.requestKey, code: 'PLAN_LIMIT_EXCEEDED', message: 'limit', limit: 1, allowedUntil: 1, used: 1, outstanding: 0, periodEnd: '2099-01-01T00:00:00.000Z' }
        : m.decideEntitlement(i);
    }),
  };
});
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => null) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn() }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/playbooks/playbookService', () => ({ getPlaybookById: jest.fn(async () => null) }));
const sim = { throwIt: false };
jest.mock('../../services/communityAiActionExecutorContracts', () => {
  const actual = jest.requireActual('../../services/communityAiActionExecutorContracts');
  return {
    ...actual,
    recordExecutionMetric: jest.fn(async () => undefined),
    recordManualSimulation: (a: any) => {
      if (sim.throwIt) throw new Error('crashed while sending');
      return actual.recordManualSimulation(a);
    },
  };
});
jest.mock('../../db/communityAiActionStore', () => ({
  getCommunityAiActionById: jest.fn(async (id: string) => {
    const hit = db.actions.find((r) => r.id === id);
    return hit ? { data: { ...hit }, error: null } : { data: null, error: new Error('nf') };
  }),
}));
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: ORG, organizationId: ORG })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

const ORG = '00000000-0000-4000-8000-00000000000a';

import executeRoute from '../../../pages/api/community-ai/actions/execute';
import { deriveAutoIdempotencyKey } from '../../services/communityAiActionExecutorContracts';

const row = (over: Row = {}): Row => ({
  id: 'act-1', tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'like',
  target_id: 'urn:li:activity:1', suggested_text: 'x', playbook_id: null, execution_mode: 'manual',
  status: 'pending', requires_human_approval: false, requires_approval: false, approved_at: null, risk_level: 'low',
  idempotency_key: null, skip_reason: null, execution_result: null,
  dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, dispatch_acknowledged_at: null,
  ...over,
});
const theRow = () => db.actions.find((r) => r.id === 'act-1')!;

async function execute(body: Row = { action_id: 'act-1', approved: true }) {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (executeRoute as any)({ method: 'POST', headers: {}, query: {}, body }, res);
  return res;
}

beforeEach(() => {
  db.actions = [];
  db.refused = [];
  usage.impl = async () => ({ allowed: true });
  sim.throwIt = false;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('a normal manual run: persisted by the real mapping inside the CHECK, lease cleared', async () => {
  db.actions = [row()];
  const res = await execute();
  expect(db.refused).toEqual([]);
  expect(res.statusCode).toBe(200);
  expect(res.body).toMatchObject({ status: 'sent_unverified' });
  expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'SENT_UNVERIFIED', dispatch_lease_id: null });
});

it('deduplicated persist (real 23505 shape): row quarantined, answer describes THIS row', async () => {
  const key = deriveAutoIdempotencyKey({ organization_id: ORG, platform: 'linkedin', action_type: 'like', target_id: 'urn:li:activity:1' });
  db.actions = [row({ id: 'act-0', status: 'executed', idempotency_key: key }), row()];
  const res = await execute();
  expect(res.statusCode).toBe(200);
  expect(res.body).toMatchObject({ status: 'sent_unverified', deduplicated: true, prior_action_id: 'act-0' });
  expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
  expect((await execute()).statusCode).toBe(409);
});

it('S-2: lease taken from under the run -> real persist refuses (STATE_MISMATCH), the other holder is not overwritten', async () => {
  db.actions = [row()];
  usage.impl = async () => {
    Object.assign(theRow(), { dispatch_lease_id: 'stolen', dispatch_lease_holder_id: 'community_ai_scheduler' });
    return { allowed: true };
  };
  const res = await execute();
  expect(res.statusCode).toBe(500);
  expect(res.body).toMatchObject({ error: 'TERMINAL_WRITE_FAILED', retryable: false });
  expect(res.body.execution.response).toMatchObject({ persist_error: 'STATE_MISMATCH' });
  expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: 'stolen', skip_reason: null });
});

it('S-5: a throw before the send boundary -> 503 retryable, row released and claimable', async () => {
  db.actions = [row()];
  usage.impl = async () => { throw new Error('usage store down'); };
  const res = await execute();
  expect(res.statusCode).toBe(503);
  expect(res.body).toMatchObject({ error: 'EXECUTION_NOT_STARTED', retryable: true });
  expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: null });
  usage.impl = async () => ({ allowed: true });
  expect((await execute()).statusCode).toBe(200);
});

it('S-5 CONTROL: a throw after the send boundary -> 500 outcome unknown, quarantined, never re-run', async () => {
  db.actions = [row()];
  sim.throwIt = true;
  const res = await execute();
  expect(res.statusCode).toBe(500);
  expect(res.body).toMatchObject({ error: 'EXECUTION_OUTCOME_UNKNOWN', retryable: false });
  expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
  sim.throwIt = false;
  expect((await execute()).statusCode).toBe(409);
});

it('review F-7(a): a refusal (plan limit, before the send boundary) whose terminal write fails -> 503 sent:false retryable, never quarantined', async () => {
  db.actions = [row()];
  usage.impl = async () => {
    // The terminal write then fails its lease guard (STATE_MISMATCH).
    Object.assign(theRow(), { dispatch_lease_id: 'stolen', dispatch_lease_holder_id: 'community_ai_scheduler' });
    return { allowed: false, reason: 'limit' };
  };
  const res = await execute();
  expect(res.body.execution.response).toMatchObject({ persist_error: 'STATE_MISMATCH' });
  expect(res.statusCode).toBe(503);
  expect(res.body).toMatchObject({ error: 'TERMINAL_WRITE_FAILED', sent: false, retryable: true });
  // The other holder's lease is untouched; nothing is quarantined.
  expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: 'stolen', skip_reason: null });
});
