/**
 * Review F-5: the manual execute route presented an outcome-unknown run as a
 * failure: event 'failed' (feeding last_event_type and the repeated-failure
 * webhook) and HTTP 400 with no error code, which the inbox hook rendered as
 * "Execution failed" - an invitation to resend something that may be live.
 *
 * The REAL route -> REAL executor -> REAL LinkedIn connector, with only
 * `fetch` mocked (a 502 after the comment POST = outcome unknown, review F-1),
 * over a filter-applying table. The action log already holds 3 'failed'
 * events for the action, so the repeated-failure webhook WOULD fire if this
 * run were counted as a failure (the scenario exists: see the CONTROL).
 */
type Row = Record<string, any>;
const db = { actions: [] as Row[] };

function actionsTable() {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const run = async (single: boolean) => {
    await Promise.resolve();
    const hits = db.actions.filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, patch);
    const out = hits.map((r) => ({ ...r }));
    return single ? { data: out[0] ?? null, error: null } : { data: out, error: null };
  };
  const q: any = {
    select: () => q,
    insert: () => q,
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
/** Three prior 'failed' events for the action (the repeated-failure webhook threshold). */
function logsTable() {
  const filters: Array<(r: Row) => boolean> = [];
  const logs = [1, 2, 3].map((i) => ({ id: `log-${i}`, action_id: 'act-1', event_type: 'failed' }));
  const q: any = {};
  for (const m of ['select', 'insert', 'order', 'limit', 'gte']) q[m] = () => q;
  q.eq = (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; };
  q.then = (ok: any, ko: any) => Promise.resolve({ data: logs.filter((r) => filters.every((f) => f(r))), error: null }).then(ok, ko);
  return q;
}
function otherTable() {
  const q: any = {};
  for (const m of ['select', 'insert', 'update', 'upsert', 'eq', 'is', 'in', 'gte', 'lte', 'order', 'limit']) q[m] = () => q;
  q.maybeSingle = async () => ({ data: null, error: null });
  q.then = (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko);
  return q;
}
const from = (t: string) =>
  t === 'community_ai_actions' ? actionsTable() : t === 'community_ai_action_logs' ? logsTable() : otherTable();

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
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => ({ access_token: 'tok' })) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn() }));
const events: Row[] = [];
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async (e: Row) => { events.push(e); }) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
const webhooks: Row[] = [];
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async (w: Row) => { webhooks.push(w); }) }));
jest.mock('../../services/playbooks/playbookService', () => ({ getPlaybookById: jest.fn(async () => null) }));
jest.mock('../../db/communityAiActionStore', () => ({
  getCommunityAiActionById: jest.fn(async (id: string) => {
    const hit = db.actions.find((r) => r.id === id);
    return hit ? { data: { ...hit }, error: null } : { data: null, error: new Error('nf') };
  }),
}));
const ORG = '00000000-0000-4000-8000-00000000000a';
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: ORG, organizationId: ORG })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import executeRoute from '../../../pages/api/community-ai/actions/execute';

const row = (over: Row = {}): Row => ({
  id: 'act-1', tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'reply',
  target_id: 'urn:li:activity:1', suggested_text: 'thanks', playbook_id: null, execution_mode: 'api',
  status: 'pending', requires_human_approval: false, requires_approval: false, approved_at: null, risk_level: 'low',
  idempotency_key: null, skip_reason: null, execution_result: null,
  dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, dispatch_acknowledged_at: null,
  ...over,
});
const theRow = () => db.actions.find((r) => r.id === 'act-1')!;
const posts: string[] = [];

function linkedinFetch(writeStatus: number) {
  posts.length = 0;
  (global as any).fetch = jest.fn(async (url: any, init: any) => {
    if (String(init?.method || 'GET') === 'POST') {
      posts.push(String(url));
      return { ok: writeStatus < 300, status: writeStatus, text: async () => '<html>bad gateway</html>' };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ sub: 'member-1' }) };
  });
}

async function execute() {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (executeRoute as any)({ method: 'POST', headers: {}, query: {}, body: { action_id: 'act-1', approved: true } }, res);
  return res;
}

beforeEach(() => {
  db.actions = [row()];
  events.length = 0;
  webhooks.length = 0;
  usage.impl = async () => ({ allowed: true });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('F-5: the manual route presents an outcome-unknown run as outcome unknown', () => {
  it('502 after the LinkedIn comment POST: 202 EXECUTION_OUTCOME_UNKNOWN, retryable:false, presented status', async () => {
    linkedinFetch(502);
    const res = await execute();
    expect(posts).toHaveLength(1); // the write request was issued (scenario exists)
    expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(res.statusCode).toBe(202);
    expect(res.body).toMatchObject({
      error: 'EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      outcome_unknown: true,
      status: 'sent_unverified',
    });
  });

  it('the outcome event is skipped/OUTCOME_UNKNOWN (not failed) and the repeated-failure webhook does not fire', async () => {
    linkedinFetch(502);
    await execute();
    const outcome = events.filter((e) => e.event_type !== 'approved');
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toMatchObject({ event_type: 'skipped', event_payload: expect.objectContaining({ reason: 'OUTCOME_UNKNOWN' }) });
    expect(webhooks.filter((w) => w.message === 'Repeated action failures detected')).toHaveLength(0);
  });

  it('CONTROL: a genuine failure (plan limit, nothing sent) is still event failed, 400, and fires the webhook', async () => {
    linkedinFetch(201);
    usage.impl = async () => ({ allowed: false, reason: 'limit' });
    const res = await execute();
    expect(posts).toHaveLength(0);
    expect(res.statusCode).toBe(400);
    expect(events.filter((e) => e.event_type === 'failed')).toHaveLength(1);
    expect(webhooks.filter((w) => w.message === 'Repeated action failures detected')).toHaveLength(1);
  });
});
