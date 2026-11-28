/**
 * Review F-8: three user-facing writers ignored the dispatch lease and could
 * re-state a row someone holds (the manual route / scheduler mid-run, an
 * extension dispatch), hiding a send that may be in flight:
 *   - POST /api/community-ai/actions {status:'skipped'}  (user skip)
 *   - POST /api/community-ai/actions/approve             (approve)
 *   - POST /api/community-ai/actions/execute's approval-required mark
 * The REAL routes run over one in-memory table whose update applies every
 * filter. For each: CONTROL (free row -> written) and leased row -> 409
 * ACTION_LEASED, row untouched.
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
function otherTable() {
  const q: any = {};
  for (const m of ['select', 'insert', 'update', 'upsert', 'eq', 'is', 'in', 'gte', 'lte', 'order', 'limit']) q[m] = () => q;
  q.maybeSingle = async () => ({ data: null, error: null });
  q.then = (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko);
  return q;
}
const from = (t: string) => (t === 'community_ai_actions' ? actionsTable() : otherTable());
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => from(t) }));
const ORG = 'org-1';
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: ORG, organizationId: ORG })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
  resolveActionRole: jest.fn(async () => ({ role: 'COMPANY_ADMIN' })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../db/communityAiActionStore', () => ({
  getCommunityAiActionById: jest.fn(async (id: string) => {
    const hit = db.actions.find((r) => r.id === id);
    return hit ? { data: { ...hit }, error: null } : { data: null, error: new Error('nf') };
  }),
}));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined), notifyCommunityAiBulk: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: jest.fn() }));
jest.mock('../../services/playbooks/playbookService', () => ({ getPlaybookById: jest.fn(async () => null) }));
jest.mock('../../services/playbooks/playbookValidator', () => ({
  validateActionAgainstPlaybook: jest.fn(() => ({ allowed: true, requires_approval: true })),
}));
const executorRuns: string[] = [];
jest.mock('../../services/communityAiActionExecutor', () => ({
  executeAction: jest.fn(async () => { executorRuns.push('run'); return { ok: true, status: 'executed' }; }),
  loadHistoryMetrics: jest.fn(async () => null),
}));

import actionsRoute from '../../../pages/api/community-ai/actions';
import approveRoute from '../../../pages/api/community-ai/actions/approve';
import executeRoute from '../../../pages/api/community-ai/actions/execute';

const LEASE = { dispatch_lease_id: 'lease-x', dispatch_lease_holder_id: 'holder-ext', dispatch_lease_expires_at: '2099-01-01T00:00:00.000Z' };
const row = (over: Row = {}): Row => ({
  id: 'act-1', tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'like', target_id: 'urn:li:activity:1',
  suggested_text: 'x', playbook_id: null, execution_mode: 'browser', status: 'pending', requires_human_approval: true,
  approved_at: null, risk_level: 'low', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
  ...over,
});
async function call(route: any, body: Row) {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await route({ method: 'POST', headers: {}, query: {}, body }, res);
  return res;
}
beforeEach(() => {
  executorRuns.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('F-8: user skip', () => {
  it('CONTROL: a free row is skipped', async () => {
    db.actions = [row()];
    const res = await call(actionsRoute, { action_id: 'act-1', status: 'skipped' });
    expect(res.statusCode).toBe(200);
    expect(db.actions[0].status).toBe('skipped');
  });
  it('a leased row (extension dispatch in flight) -> 409 ACTION_LEASED, row untouched', async () => {
    db.actions = [row(LEASE)];
    const before = { ...db.actions[0] };
    const res = await call(actionsRoute, { action_id: 'act-1', status: 'skipped' });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('ACTION_LEASED');
    expect(db.actions[0]).toEqual(before);
  });
});

describe('review2 S1-8: user skip refuses a row that is not provably unsent', () => {
  it.each([
    ['a legacy reaper-mislabelled failed', { status: 'failed', execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED' } }, 'outcome_unknown'],
    ['a quarantined skipped / OUTCOME_UNKNOWN', { status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' }, 'outcome_unknown'],
    ['a skipped / SENT_UNVERIFIED', { status: 'skipped', skip_reason: 'SENT_UNVERIFIED' }, 'sent_unconfirmed'],
    ['an executed row', { status: 'executed' }, 'confirmed_sent'],
  ])('%s -> 409 OUTCOME_UNKNOWN_OPERATOR_REQUIRED, row untouched', async (_n, over, certainty) => {
    db.actions = [row(over as Row)];
    const before = { ...db.actions[0] };
    const res = await call(actionsRoute, { action_id: 'act-1', status: 'skipped' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'OUTCOME_UNKNOWN_OPERATOR_REQUIRED', send_certainty: certainty });
    expect(db.actions[0]).toEqual(before);
  });

  it('CONTROL: a plain failed row (provider refused, provably unsent) is still skippable', async () => {
    db.actions = [row({ status: 'failed', execution_result: { source: 'extension', error: 'NOT_FOUND' } })];
    const res = await call(actionsRoute, { action_id: 'act-1', status: 'skipped' });
    expect(res.statusCode).toBe(200);
    expect(db.actions[0].status).toBe('skipped');
  });
});

describe('F-8: approve', () => {
  it('CONTROL: a free pending row needing approval is approved', async () => {
    db.actions = [row()];
    const res = await call(approveRoute, { action_id: 'act-1' });
    expect(res.statusCode).toBe(200);
    expect(db.actions[0].status).toBe('approved');
  });
  it('a leased pending row -> 409 ACTION_LEASED, row untouched (still pending for its holder)', async () => {
    db.actions = [row(LEASE)];
    const before = { ...db.actions[0] };
    const res = await call(approveRoute, { action_id: 'act-1' });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('ACTION_LEASED');
    expect(db.actions[0]).toEqual(before);
  });
});

describe('F-8: execute route approval-required mark', () => {
  it('CONTROL: a free approved-but-unrecorded row is marked pending + requires_human_approval (403 APPROVAL_REQUIRED)', async () => {
    db.actions = [row({ status: 'approved', requires_human_approval: false, execution_mode: 'manual' })];
    const res = await call(executeRoute, { action_id: 'act-1', approved: true });
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toBe('APPROVAL_REQUIRED');
    expect(db.actions[0]).toMatchObject({ status: 'pending', requires_human_approval: true });
    expect(executorRuns).toEqual([]);
  });
  it('a leased row -> 409 ACTION_LEASED, row untouched, nothing executed', async () => {
    db.actions = [row({ status: 'approved', requires_human_approval: false, execution_mode: 'manual', ...LEASE })];
    const before = { ...db.actions[0] };
    const res = await call(executeRoute, { action_id: 'act-1', approved: true });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('ACTION_LEASED');
    expect(db.actions[0]).toEqual(before);
    expect(executorRuns).toEqual([]);
  });
});
