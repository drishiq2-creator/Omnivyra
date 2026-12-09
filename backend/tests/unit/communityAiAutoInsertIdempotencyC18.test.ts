/**
 * G D8 C-18, executor half: the executor's idempotency key used to be checked only at PERSIST time - AFTER
 * runExecution - so two requests with the same key both reached the provider (the key protected the ledger, not the
 * platform). With a CALLER key, auto_insert now stamps it on the row it creates, so the
 * (organization_id, idempotency_key) unique index (20260522_community_ai_execution_integrity.sql) is the claim: a
 * concurrent second request whose insert collides (23505) is refused BEFORE runExecution - nothing is sent.
 * Controls: without a caller key a 23505 keeps today's "inserted concurrently, safe to ignore" (the run proceeds).
 * Harness: as communityAiLeaseInvariantsF7.test.ts (real executeAction, mocked collaborators).
 */
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
const inserted: Array<Record<string, unknown>> = [];
const insertAnswer: { error: unknown } = { error: null };
function builder(table: string): any {
  const api: any = {
    select() { return api; }, eq() { return api; }, in() { return api; }, order() { return api; }, limit() { return api; },
    update() { return api; }, upsert() { return Promise.resolve({ error: null }); },
    maybeSingle() { return Promise.resolve({ data: null, error: null }); },
    single() { return Promise.resolve({ data: null, error: null }); },
    insert(row: Record<string, unknown>) {
      if (table === 'community_ai_actions') { inserted.push(row); return Promise.resolve(insertAnswer); }
      return Promise.resolve({ error: null });
    },
    then(res: (v: unknown) => unknown) { return Promise.resolve({ data: [], error: null }).then(res); },
  };
  return api;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => builder(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => builder(t), ownedDbRpc: async () => ({ data: null, error: null, status: 200 }) }));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => ({ access_token: 'tok' })) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn() }));
const mockConnector = jest.fn(async () => ({ success: true, platform_id: 'urn:li:comment:(urn:li:activity:1,2)' }));
jest.mock('../../services/platformConnectors/linkedinConnector', () => ({ executeAction: (...a: unknown[]) => (mockConnector as any)(...a) }));

import { executeAction } from '../../services/communityAiActionExecutor';

const ACTION = {
  id: 'a-idem', tenant_id: 't', organization_id: 'o', platform: 'linkedin', action_type: 'reply',
  target_id: 'urn:li:activity:1', suggested_text: 'hi', playbook_id: null, execution_mode: 'api',
} as any;

beforeEach(() => {
  inserted.length = 0; insertAnswer.error = null; mockConnector.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('auto_insert with a caller idempotency key', () => {
  it('stamps the key on the row it creates (the unique index becomes the claim)', async () => {
    await executeAction(ACTION, true, { source: 'manual', persist: true, auto_insert: true, idempotency_key: 'engagement-reply:k-1' });
    expect(inserted[0]).toMatchObject({ id: 'a-idem', idempotency_key: 'engagement-reply:k-1' });
  });
  it('a 23505 on that insert (another request holds the key) -> refused BEFORE the provider: nothing sent', async () => {
    insertAnswer.error = { code: '23505', message: 'duplicate key value violates unique constraint "idx_community_ai_actions_org_idempotency_key"' };
    const r: any = await executeAction(ACTION, true, { source: 'manual', persist: true, auto_insert: true, idempotency_key: 'engagement-reply:k-1' });
    expect(mockConnector).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: false, status: 'skipped', reason: 'IDEMPOTENCY_KEY_IN_USE' });
  });
  it('CONTROL: without a caller key a 23505 keeps today\'s behaviour (the run proceeds; the provider is called)', async () => {
    insertAnswer.error = { code: '23505', message: 'duplicate key' };
    await executeAction(ACTION, true, { source: 'manual', persist: true, auto_insert: true });
    expect(mockConnector).toHaveBeenCalledTimes(1);
    expect(inserted[0]).not.toHaveProperty('idempotency_key');
  });
});
