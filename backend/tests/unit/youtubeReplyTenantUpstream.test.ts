/**
 * 5b-pre (b), CT 2026-12-11: a YouTube reply with no tenant / organization can NOT reach the connector (and so the
 * reply meter) on the real execution path. runExecution (reached through executeAction) calls validateAction, which
 * refuses TENANT_ID_REQUIRED / ORGANIZATION_ID_REQUIRED, BEFORE runApiExecution - the ONLY production caller of
 * connector.executeAction. This is a PIN of existing behaviour (green on the base by design); the connector's own
 * pre-send refusal (YOUTUBE_METER_NO_TENANT, youtubeNativeMeterSeam R8) is defence in depth behind it.
 * Harness: the same mocks as communityAiExecutionBoundary.test.ts (the side-effect functions are spies).
 */

let policy: Record<string, unknown>;
// Round 24D / G-7: contact governance (suppression) is its own boundary, pinned in
// suppressionCommunity*.test.ts. This suite tests a different gate, so the
// governance check is held at "allowed" here.
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
// Round 28: the real fail-closed evaluator decides over this value (configured row unless stated).
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => policy, () => ((policy as any).__state ?? 'configured')));
jest.mock('../../services/communityAiActionExecutorContracts', () => {
  const actual = jest.requireActual('../../services/communityAiActionExecutorContracts');
  return {
    ...actual,
    recordExecutionMetric: jest.fn(async () => undefined),
    resolveExecutionMode: jest.fn(async () => 'api'),
    loadHistoryMetrics: jest.fn(async () => null),
    runApiExecution: jest.fn(async () => ({ ok: true, status: 'executed' })),
    runRpaExecution: jest.fn(async () => ({ ok: true, status: 'executed' })),
    prepareBrowserDispatch: jest.fn(() => ({ ok: true, status: 'dispatched' })),
  };
});
jest.mock('../../services/communityAiActionLogService', () => ({
  logCommunityAiActionEvent: jest.fn(async () => undefined),
}));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/playbooks/playbookService', () => ({
  getPlaybookById: jest.fn(async () => ({ id: 'pb-1', name: 'Engage', status: 'active' })),
}));
jest.mock('../../services/playbooks/playbookValidator', () => ({
  validateActionAgainstPlaybook: jest.fn(() => ({ allowed: true })),
}));
jest.mock('../../services/usageEnforcementService', () => ({
  checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })),
}));
// ENTITLEMENT (Agent C 2026-11-29): the executor / hand-out now decide through entitlementDecision; plan entitlement is
// not under test here - the allow-all double is the successor of the checkUsageBeforeExecution: allowed mock above.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => null) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn(async () => ({ success: true })) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: jest.fn() } }));
jest.mock('../../db/writeOwner', () => {
  const chain: any = {
    insert: jest.fn(async () => ({ error: null })),
    select: jest.fn(() => chain),
    eq: jest.fn(() => chain),
    maybeSingle: jest.fn(async () => ({ data: null, error: null })),
  };
  return { ownedDbTable: jest.fn(() => chain) };
});

import { executeAction } from '../../services/communityAiActionExecutorRuntime';
import { runApiExecution, runRpaExecution, prepareBrowserDispatch } from '../../services/communityAiActionExecutorContracts';

const action = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'act-yt-1', tenant_id: 'org-1', organization_id: 'org-1', platform: 'youtube', action_type: 'reply',
    target_id: 'UgxTOP', suggested_text: 'Thanks!', playbook_id: null, execution_mode: 'api',
    requires_human_approval: false, risk_level: 'low', ...overrides,
  }) as any;
const sideEffects = () =>
  (runApiExecution as jest.Mock).mock.calls.length + (runRpaExecution as jest.Mock).mock.calls.length + (prepareBrowserDispatch as jest.Mock).mock.calls.length;

describe('(b) a YouTube reply without a tenant never reaches runApiExecution (the connector)', () => {
  beforeEach(() => { jest.clearAllMocks(); policy = { execution_enabled: true, auto_rules_enabled: false, require_human_approval: false, __state: 'missing_row' }; });

  it('CONTROL scenario exists: with tenant and organization the YouTube reply reaches runApiExecution once', async () => {
    const r = await executeAction(action(), true, { source: 'manual' });
    expect(r).toMatchObject({ ok: true, status: 'executed' });
    expect(runApiExecution).toHaveBeenCalledTimes(1);
  });

  it.each([null, undefined, ''])('CRITICAL organization_id %p => ORGANIZATION_ID_REQUIRED, zero side effects', async (bad) => {
    const r = await executeAction(action({ organization_id: bad }), true, { source: 'manual' });
    expect(r).toMatchObject({ ok: false, status: 'failed', error: 'ORGANIZATION_ID_REQUIRED' });
    expect(sideEffects()).toBe(0);
  });

  it.each([null, undefined, ''])('CRITICAL tenant_id %p => TENANT_ID_REQUIRED, zero side effects', async (bad) => {
    const r = await executeAction(action({ tenant_id: bad }), true, { source: 'manual' });
    expect(r).toMatchObject({ ok: false, status: 'failed', error: 'TENANT_ID_REQUIRED' });
    expect(sideEffects()).toBe(0);
  });

  it('runApiExecution has exactly one production caller, runExecution, and validateAction runs before it there', () => {
    const fs = require('fs'); const path = require('path');
    const s: string = fs.readFileSync(path.join(__dirname, '../../services/communityAiActionExecutorRuntime.ts'), 'utf8');
    const v = s.indexOf('const validation = validateAction(action);');
    const run = s.indexOf('await runApiExecution(action)');
    expect(v).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(v);
    expect(s.split('runApiExecution(').length - 1).toBe(1);
  });
});

// ── G on 5271b3d73 (N2): the "only caller" claims are REPO-WIDE, not one file: a second production path into the
// connector (which could skip validateAction) fails here. Shared git-grep scanner (never a Node tree walk).
import { filesMatching, isTestPath } from '../helpers/sourcePopulation';

describe('G N2 repo-wide: the only production paths into a connector', () => {
  const RUN_API = 'runApiExecution[[:space:]]*[(]';
  const CONNECTOR_EXEC = '[.]executeAction[[:space:]]*[(]';
  it('runApiExecution( is called in exactly one production file: communityAiActionExecutorRuntime.ts', () => {
    const all = filesMatching(RUN_API, { includeTests: true });
    expect(all).toContain('backend/tests/unit/communityAiCredentialsUnavailableB2.test.ts'); // CONTROL: the scan sees a real call
    expect(all.filter((rel) => !isTestPath(rel))).toEqual(['backend/services/communityAiActionExecutorRuntime.ts']);
  });
  it('connector .executeAction( is called in exactly one production file: communityAiActionExecutorContracts.ts (inside runApiExecution)', () => {
    const all = filesMatching(CONNECTOR_EXEC, { includeTests: true });
    expect(all).toContain('backend/tests/unit/communityAiOutcomeResolutionF3.test.ts'); // CONTROL: the scan sees a real call
    expect(all.filter((rel) => !isTestPath(rel))).toEqual(['backend/services/communityAiActionExecutorContracts.ts']);
    const fs = require('fs'); const path = require('path');
    const s: string = fs.readFileSync(path.join(__dirname, '../../services/communityAiActionExecutorContracts.ts'), 'utf8');
    expect(s.match(/\.executeAction\s*\(/g)).toHaveLength(1);
    const def = s.search(/(function|const)\s+runApiExecution\b/);
    const call = s.search(/connector\.executeAction\(/);
    expect(def).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(def);
    const nextTop = s.slice(def + 1).search(/\n(export )?(const|function|async function) /);
    expect(nextTop === -1 || call < def + 1 + nextTop).toBe(true); // the call is INSIDE runApiExecution
  });
});
