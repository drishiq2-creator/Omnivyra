/**
 * R3 (owner 11-28): a claimed browser command is NEVER re-offered, whatever the
 * client build. Before the fix a client without `x-omnivyra-dispatch-renewal: 1`
 * (v1.3.9) was offered any pending browser row whose lease had lapsed: a second
 * claim on work the first holder may already have sent.
 *
 * The REAL route runs over an in-memory community_ai_actions table whose `or()`
 * is the real PostgREST expression (orFilter), so the legacy branch is modelled
 * faithfully and this file fails against the pre-fix route (see the commit).
 * Session = the REAL signed token (extensionSessionService).
 */
process.env.EXTENSION_SESSION_SECRET = 'test-extension-session-secret-not-production';
import { orFilter } from '../helpers/rpaClaimQueueDouble';

type Row = Record<string, any>;
const ORG = 'org-r3-1';
const db: { actions: Row[] } = { actions: [] };

function actionsQuery() {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    or: (expr: string) => { filters.push(orFilter(expr)); return q; },
    order: () => q,
    limit: () => q,
    update: (p: Row) => { patch = p; return q; },
    maybeSingle: async () => {
      const hit = db.actions.find((r) => filters.every((f) => f(r)));
      if (hit && patch) Object.assign(hit, patch);
      return { data: hit ? { id: hit.id } : null, error: null };
    },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      Promise.resolve({ data: db.actions.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r })), error: null }).then(ok, ko),
  };
  return q;
}
const policyQuery = () => {
  const q: any = { select: () => q, order: () => q, limit: async () => ({ data: [{ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false, updated_at: '2026-11-01T00:00:00Z', updated_by: null }], error: null }) };
  return q;
};
const from = (t: string) => {
  if (t === 'community_ai_actions') return actionsQuery();
  if (t === 'community_ai_platform_policy') return policyQuery();
  const q: any = { update: () => q, eq: () => q, select: () => q, limit: async () => ({ data: [{ id: 's' }], error: null }), insert: async () => ({ error: null }) };
  return q;
};

// ENTITLEMENT (Agent C 2026-11-29): the hand-out decides the plan limit through entitlementDecision (fail-closed). Plan
// entitlement is not under test here; before this change the real checkUsageBeforeExecution answered 'allowed' over
// this suite's doubles (they carry no plan rows). The allow-all double keeps exactly that outcome, explicitly.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async (req: any, res: any) => {
    const svc = jest.requireActual('../../services/extensionSessionService');
    const session = svc.verifyExtensionSessionToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!session) { res.status(401).json({ success: false, error: 'INVALID_SESSION' }); return null; }
    return { session };
  },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/engagementCapabilityMap', () => ({
  CAPABILITY_MAP_VERSION: 'cap-test', resolveEngagementCapability: () => ({ status: 'api_verified' }),
}));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ isCurrentlyDisabled: () => false }));
jest.mock('@/backend/services/extensionCommandSchema', () => ({
  COMMAND_SCHEMA_VERSION: 'schema-test', validateCommandPayload: (_p: string, _a: string, payload: Row) => ({ ok: true, payload }),
}));
jest.mock('@/backend/services/communityAiExecutionResultService', () => ({
  recordExecutionMetric: async () => undefined, persistExecutionResult: async () => ({ ok: true }),
}));
jest.mock('@/backend/services/rpaWorker/rpaAccountTier', () => ({ resolveAccountTier: async () => 'business' }));

import route from '../../../pages/api/extension/commands';
import { issueExtensionSessionToken } from '../../services/extensionSessionService';
import { __resetCommunityAiPlatformPolicyCacheForTests } from '../../services/communityAiPlatformPolicyService';

const PAST = '2026-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const row = (id: string, lease: { id: string | null; exp: string | null; holder?: string | null }): Row => ({
  id, organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
  action_type: 'reply', target_id: `comment-${id}`, suggested_text: 'Thanks!', created_at: '2026-11-03T10:00:00Z',
  dispatch_lease_id: lease.id, dispatch_lease_expires_at: lease.exp, dispatch_lease_holder_id: lease.holder ?? (lease.id ? 'first-holder' : null),
  execution_correlation_id: `corr-${id}`, command_chain: null, command_chain_index: 0, approved_at: '2026-11-03T09:59:00Z',
});

const token = () => issueExtensionSessionToken({
  userId: 'user-r3-1', orgId: ORG, expiresAt: Date.now() + 3600_000, hmacNonce: 'hn-r3-1', product: 'linkedin_engagement' as any,
});

async function poll(renewalCapable: boolean) {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  const headers: Record<string, string> = { authorization: `Bearer ${token()}`, 'x-omnivyra-capability-version': 'cap-test' };
  if (renewalCapable) headers['x-omnivyra-dispatch-renewal'] = '1';
  await (route as any)({ method: 'GET', url: '/api/extension/commands', query: {}, body: {}, headers }, res);
  return { status: res.statusCode, ids: (res.body?.commands ?? []).map((c: Row) => c.id).sort() };
}

beforeEach(() => {
  __resetCommunityAiPlatformPolicyCacheForTests();
  db.actions = [
    row('never-claimed', { id: null, exp: null }),
    row('claimed-lapsed', { id: 'lease-old', exp: PAST }),
    row('claimed-live', { id: 'lease-live', exp: FUTURE }),
  ];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('R3: a claimed command is never re-offered, whatever the client build', () => {
  it('LEGACY client (no renewal header): offered only the never-claimed row; the lapsed claim is untouched', async () => {
    const r = await poll(false);
    expect(r).toEqual({ status: 200, ids: ['never-claimed'] });
    const lapsed = db.actions.find((a) => a.id === 'claimed-lapsed')!;
    expect(lapsed).toMatchObject({ dispatch_lease_id: 'lease-old', dispatch_lease_holder_id: 'first-holder', dispatch_lease_expires_at: PAST });
  });

  it('CONTROL: renewal-capable client gets the same set (one predicate for every build)', async () => {
    const r = await poll(true);
    expect(r).toEqual({ status: 200, ids: ['never-claimed'] });
  });

  it('CONTROL: the never-claimed row IS claimed by the legacy client (the scenario exists)', async () => {
    await poll(false);
    expect(db.actions.find((a) => a.id === 'never-claimed')!.dispatch_lease_id).toEqual(expect.stringMatching(/^lease-/));
  });

  it('atomic half: a row claimed between the list read and the claim CAS is not taken over', async () => {
    // Only the lapsed row exists, and its lease id is set: even if a read let it
    // through, the CAS requires dispatch_lease_id IS NULL.
    db.actions = [row('raced', { id: 'lease-other', exp: null, holder: 'other-holder' })];
    const r = await poll(false);
    expect(r.ids).toEqual([]);
    expect(db.actions[0]).toMatchObject({ dispatch_lease_id: 'lease-other', dispatch_lease_holder_id: 'other-holder' });
  });
});
