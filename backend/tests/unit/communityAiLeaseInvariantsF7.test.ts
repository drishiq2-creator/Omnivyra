/**
 * Review F-7 (a) (b) (c), pure / real-executor parts.
 *
 * (a) postExecuteDisposition honours the send boundary on the NON-throw path:
 *     a failed terminal write before the boundary = provably unsent = release.
 * (b) post-send side effects (notify, webhook, usage) cannot throw out of the
 *     real executeAction after a confirmed send: the result stays 'executed'.
 *     (Characterisation: each was already wrapped in try/catch at 87e8dac0c;
 *     this pins it.)
 * (c) the server claim TTL strictly exceeds the longest executor timeout with
 *     margin, and both server claimants use it.
 */
import { readFileSync } from 'fs';

jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({ insert: async () => ({ error: null }) }) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: () => ({ insert: async () => ({ error: null }) }) }));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
// ENTITLEMENT (Agent C 2026-11-29): the executor / hand-out now decide through entitlementDecision; plan entitlement is
// not under test here - the allow-all double is the successor of the checkUsageBeforeExecution: allowed mock above.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
const boom = () => { throw new Error('side effect down'); };
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => boom()) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => boom()) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => boom()) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => boom()) }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => ({ access_token: 'tok' })) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn() }));
jest.mock('../../services/platformConnectors/linkedinConnector', () => ({
  executeAction: jest.fn(async () => ({ success: true, platform_id: 'urn:li:comment:(urn:li:activity:1,2)' })),
}));

import { postExecuteDisposition, SERVER_CLAIM_LEASE_MS } from '../../services/communityAiActionLease';
import { EXECUTION_TIMEOUTS_MS } from '../../services/communityAiActionExecutorContracts';
import { executeAction } from '../../services/communityAiActionExecutor';
import { notifyCommunityAi } from '../../services/communityAiNotificationService';
import { sendCommunityAiWebhooks } from '../../services/communityAiWebhookService';

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('F-7(a): postExecuteDisposition non-throw path honours the send boundary', () => {
  const failedWrite = { ok: false, status: 'failed', error: 'STATE_MISMATCH', response: { persist_error: 'STATE_MISMATCH' } };
  it('persist_error before the boundary -> release', () => {
    expect(postExecuteDisposition({ threw: false, result: failedWrite, sendBoundaryReached: false })).toEqual({ kind: 'release' });
  });
  it('CONTROL: persist_error after the boundary -> quarantine', () => {
    expect(postExecuteDisposition({ threw: false, result: failedWrite, sendBoundaryReached: true }).kind).toBe('quarantine');
  });
  it('a deduplicated persist is quarantined whatever the boundary (the key already names a terminal row)', () => {
    expect(postExecuteDisposition({ threw: false, result: { ok: true, status: 'executed', deduplicated: true }, sendBoundaryReached: false }).kind).toBe('quarantine');
  });
});

describe('F-7(b): a confirmed send stays confirmed when every post-send side effect throws', () => {
  it('real executor, notify + webhook + usage all throw -> result executed, nothing thrown', async () => {
    const result = await executeAction(
      { id: 'a1', tenant_id: 't', organization_id: 'o', platform: 'linkedin', action_type: 'reply', target_id: 'urn:li:activity:1', suggested_text: 'hi', playbook_id: null, execution_mode: 'api' } as any,
      true,
      { source: 'manual', notify: true, webhook: true },
    );
    // The scenario exists: the side effects were invoked (and threw).
    expect(notifyCommunityAi).toHaveBeenCalled();
    expect(sendCommunityAiWebhooks).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, status: 'executed' });
  });
});

describe('F-7(c): server claim TTL outlives the longest executor run with margin', () => {
  it('SERVER_CLAIM_LEASE_MS >= 3x the longest EXECUTION_TIMEOUTS_MS', () => {
    const longest = Math.max(...Object.values(EXECUTION_TIMEOUTS_MS));
    expect(longest).toBe(5 * 60 * 1000);
    expect(SERVER_CLAIM_LEASE_MS).toBeGreaterThanOrEqual(3 * longest);
  });
  it('both server claimants use the shared TTL (no private constant)', () => {
    const route = readFileSync('pages/api/community-ai/actions/execute.ts', 'utf8');
    const scheduler = readFileSync('backend/services/communityAiScheduler.ts', 'utf8');
    expect(route).toMatch(/const MANUAL_EXECUTE_CLAIM_LEASE_MS = SERVER_CLAIM_LEASE_MS;/);
    expect(scheduler).toContain('claimAtMs + SERVER_CLAIM_LEASE_MS');
    expect(scheduler).not.toMatch(/SCHEDULER_CLAIM_LEASE_MS\s*=/);
  });
});
