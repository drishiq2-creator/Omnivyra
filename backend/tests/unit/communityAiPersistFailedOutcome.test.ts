/**
 * G D6 C-14 (correct-sending BLOCKER): when persistExecutionResult fails AFTER runExecution, the executor returned
 * { ...runResult, ok:false, status:'failed', error:'PERSIST_FAILED', response.persist_error } - and
 * classifyResultCertainty called that 'confirmed_not_sent', although the provider call may have happened. Every caller
 * keying on status 'failed' / ok:false then told the user it failed (reply.ts: 502 PLATFORM_EXECUTION_FAILED) and a
 * resend posted a duplicate public comment.
 *
 * Under test:
 *  - classifyResultCertainty: a 'failed' result carrying response.persist_error is NEVER confirmed_not_sent;
 *  - the executor's PERSIST_FAILED branch sets reason 'OUTCOME_UNKNOWN' when the run was a send (anything the shared
 *    classifier does not call confirmed_not_sent: executed / sent_unverified / dispatched / outcome unknown);
 *  - CONTROL: a run the provider REFUSED (confirmed_not_sent) keeps no OUTCOME_UNKNOWN reason; a plain provider refusal
 *    with no persist error stays confirmed_not_sent.
 * Harness: the real executeAction (as communityAiLeaseInvariantsF7.test.ts), with a database whose writes fail.
 */
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
// A database that accepts inserts (event / audit logs) but fails every update / select / upsert: the terminal write of
// the action row cannot land.
function failingBuilder(): any {
  const fail = { data: null, error: { message: 'PERSIST_DOWN', code: 'XX000' }, count: null };
  const b: any = new Proxy(function () { /* callable */ }, {
    get(_t, prop) {
      if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve(fail).then(res);
      if (prop === 'insert') return async () => ({ error: null });
      return () => b;
    },
    apply() { return b; },
  });
  return b;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => failingBuilder(), rpc: async () => ({ data: null, error: { message: 'PERSIST_DOWN' } }) } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => failingBuilder(),
  ownedDbRpc: async () => ({ data: null, error: { message: 'PERSIST_DOWN' }, status: 500 }),
}));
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
const mockConnector = jest.fn();
jest.mock('../../services/platformConnectors/linkedinConnector', () => ({ executeAction: (...a: unknown[]) => mockConnector(...a) }));

import { executeAction } from '../../services/communityAiActionExecutor';
import { classifyResultCertainty, OUTCOME_UNKNOWN_SKIP_REASON } from '../../services/communityAiPersistedStatus';

const ACTION = {
  id: 'a-persist', tenant_id: 't', organization_id: 'o', platform: 'linkedin', action_type: 'reply',
  target_id: 'urn:li:activity:1', suggested_text: 'hi', playbook_id: null, execution_mode: 'api',
} as any;

beforeEach(() => {
  mockConnector.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('classifyResultCertainty: a failed terminal write never proves "not sent"', () => {
  it('status failed + response.persist_error -> outcome_unknown (never confirmed_not_sent)', () => {
    expect(classifyResultCertainty({ ok: false, status: 'failed', error: 'PERSIST_FAILED', response: { persist_error: 'PERSIST_FAILED' } } as any))
      .toBe('outcome_unknown');
  });
  it('CONTROL: a provider refusal with no persist error stays confirmed_not_sent', () => {
    expect(classifyResultCertainty({ ok: false, status: 'failed', error: 'PROVIDER_REJECTED' } as any)).toBe('confirmed_not_sent');
  });
});

describe('the executor\'s PERSIST_FAILED branch (real executeAction, failing database)', () => {
  it('a SEND (provider confirmed) whose terminal write fails -> reason OUTCOME_UNKNOWN, certainty outcome_unknown', async () => {
    mockConnector.mockResolvedValue({ success: true, platform_id: 'urn:li:comment:(urn:li:activity:1,2)' });
    const r: any = await executeAction(ACTION, true, { source: 'manual', persist: true });
    expect(mockConnector).toHaveBeenCalledTimes(1);                  // the send happened (scenario exists)
    expect(r.response?.persist_error).toBeTruthy();                   // ... and its terminal write failed
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(OUTCOME_UNKNOWN_SKIP_REASON);
    expect(classifyResultCertainty(r)).toBe('outcome_unknown');
  });
  it('a permissive send (sent_unverified) whose terminal write fails -> reason OUTCOME_UNKNOWN', async () => {
    mockConnector.mockResolvedValue({ platform_id: 'urn:li:comment:(urn:li:activity:1,3)' });
    const r: any = await executeAction(ACTION, true, { source: 'manual', persist: true });
    expect(r.response?.persist_error).toBeTruthy();
    expect(r.reason).toBe(OUTCOME_UNKNOWN_SKIP_REASON);
  });
  it('CONTROL: a run that never reached the provider (refused before the send) whose terminal write fails -> no OUTCOME_UNKNOWN reason', async () => {
    mockConnector.mockResolvedValue({ success: false, error: 'COMMENT_REJECTED' });
    // source 'bulk', no playbook: the executor refuses before the provider call in this harness (scenario pinned below)
    const r: any = await executeAction(ACTION, true, { source: 'bulk', persist: true });
    expect(mockConnector).not.toHaveBeenCalled();                     // nothing was sent (scenario exists)
    expect(r.response?.persist_error).toBeTruthy();                   // ... and the terminal write failed
    expect(r.reason).not.toBe(OUTCOME_UNKNOWN_SKIP_REASON);           // the executor does not claim an unknown send
  });
});
