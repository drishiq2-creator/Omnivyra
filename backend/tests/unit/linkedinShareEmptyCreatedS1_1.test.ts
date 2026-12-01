/**
 * Review2 S1-1 (regression of review F-1): providerRequest treated EVERY empty
 * 2xx as outcome-unknown, but LinkedIn documents `POST /v2/ugcPosts` success as
 * 201 Created with NO body and the post URN in the X-RestLi-Id header, so every
 * successful LinkedIn share was recorded "outcome unknown".
 *
 * Fix: a per-call opt-in (emptyBodyOkStatuses) for documented empty successes;
 * the share reads its id from X-RestLi-Id. Unlisted endpoints keep the F-1 rule.
 * The REAL LinkedIn connector and the REAL executor run; only `fetch` is mocked.
 */
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: jest.fn(() => ({
      insert: jest.fn(() => Promise.resolve({ error: null })),
      select: jest.fn(() => ({
        eq: jest.fn(() => ({ eq: jest.fn(() => ({ eq: jest.fn(() => ({ eq: jest.fn(() => ({ gte: jest.fn(() => Promise.resolve({ data: [] })) })) })) })) })),
      })),
    })),
  },
}));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
// ENTITLEMENT (Agent C 2026-11-29): the executor / hand-out now decide through entitlementDecision; plan entitlement is
// not under test here - the allow-all double is the successor of the checkUsageBeforeExecution: allowed mock above.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => ({ access_token: 'test-token' })) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn(async () => ({ success: true })) }));

import { executeAction } from '../../services/communityAiActionExecutor';
import { executeAction as linkedinExecute } from '../../services/platformConnectors/linkedinConnector';

type Reply = { status: number; body?: string; headers?: Record<string, string> };
let calls: Array<{ url: string; method: string }> = [];
function scriptFetch(script: Reply[]) {
  calls = [];
  const queue = [...script];
  (global as any).fetch = jest.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), method: String(init?.method || 'GET') });
    const next = queue.shift();
    if (!next) throw new Error('unexpected fetch');
    const h = Object.fromEntries(Object.entries(next.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
      text: async () => next.body ?? '',
    };
  });
}

const USERINFO_OK: Reply = { status: 200, body: JSON.stringify({ sub: 'member-1' }) };
const SHARE_URN = 'urn:li:share:7000000000000000001';
const action = (over: Record<string, unknown> = {}) => ({
  id: 'action-1', tenant_id: 'tenant-1', organization_id: 'org-1', platform: 'linkedin',
  action_type: 'share' as const, target_id: 'https://example.com/article', suggested_text: 'worth a read',
  playbook_id: null, execution_mode: 'api' as const, ...over,
});
const writes = () => calls.filter((c) => c.method === 'POST');

describe('S1-1: LinkedIn ugcPosts 201 + empty body + X-RestLi-Id is a confirmed share', () => {
  it('connector: executed, platform_id read from X-RestLi-Id', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: '', headers: { 'X-RestLi-Id': SHARE_URN } }]);
    const r = await linkedinExecute(action() as any, 'tok');
    expect(writes()).toHaveLength(1);
    expect(writes()[0].url).toContain('/v2/ugcPosts');
    expect(r).toMatchObject({ success: true, platform_id: SHARE_URN });
    expect((r as any).outcome_unknown).toBeUndefined();
  });

  it('executor: status executed with the share URN (not skipped/OUTCOME_UNKNOWN)', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: '', headers: { 'X-RestLi-Id': SHARE_URN } }]);
    const r: any = await executeAction(action() as any, true, { source: 'manual', notify: false, webhook: false });
    expect(writes()).toHaveLength(1);
    expect(r.status).toBe('executed');
    expect(r.platform_id).toBe(SHARE_URN);
  });

  it('201 empty WITHOUT the documented header: held as outcome-unknown (the write may have landed)', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: '' }]);
    const r = await linkedinExecute(action() as any, 'tok');
    expect(writes()).toHaveLength(1);
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
  });
});

describe('S1-1 CONTROL: an endpoint that did not opt in keeps the F-1 rule', () => {
  it('comment POST (socialActions/comments) 201 + empty body -> outcome_unknown even with an X-RestLi-Id header', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: '', headers: { 'X-RestLi-Id': 'urn:li:comment:1' } }]);
    const r = await linkedinExecute(action({ action_type: 'reply', target_id: 'urn:li:activity:1' }) as any, 'tok');
    expect(writes()).toHaveLength(1);
    expect(writes()[0].url).toContain('/socialActions/');
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
    expect(String((r as any).error)).toContain('PROVIDER_EMPTY_2XX_BODY');
  });

  it('ugcPosts 200 (not the documented 201) + empty body -> outcome_unknown', async () => {
    scriptFetch([USERINFO_OK, { status: 200, body: '', headers: { 'X-RestLi-Id': SHARE_URN } }]);
    const r = await linkedinExecute(action() as any, 'tok');
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
  });
});
