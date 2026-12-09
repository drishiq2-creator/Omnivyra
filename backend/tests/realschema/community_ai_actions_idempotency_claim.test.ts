/**
 * G D12 suggestion (CT, 2026-12-06): the C-18 claim on the REAL community_ai_actions table.
 *
 * C-18 made a CALLER idempotency key (the engagement reply route's 'engagement-reply:<client key>') a claim taken
 * BEFORE the provider call: auto_insert stamps the key on the row it creates, so the partial unique index
 * idx_community_ai_actions_org_idempotency_key ON community_ai_actions (organization_id, idempotency_key)
 * WHERE idempotency_key IS NOT NULL (20260522_community_ai_execution_integrity.sql) decides which request may send.
 * The loser's insert raises 23505 and executeAction answers skipped / IDEMPOTENCY_KEY_IN_USE without calling the
 * provider. The unit suite (communityAiAutoInsertIdempotencyC18.test.ts) fakes that 23505; this suite lets the real
 * index raise it.
 *
 * Shape, exactly as the reply route calls the executor: each request mints its OWN action id (crypto.randomUUID in
 * pages/api/engagement/reply.ts), so the loser's "row already exists?" pre-check never finds the winner's row and its
 * insert always reaches the index - the outcome does not depend on which request is scheduled first.
 *
 * Concurrency, honestly: both executeAction calls are in flight at once (Promise.all) and their statements interleave,
 * but - like every suite in this project - on the ONE harness connection inside a rolled-back transaction (the
 * pgRestTranslator serialises statements, one SAVEPOINT each). A unique index sees the uncommitted row of its own
 * transaction, so the loser's 23505 is the real index's answer; a race between two separate sessions (where the
 * loser's insert waits on the winner's commit) is not modelled here.
 *
 * Real: community_ai_actions (its unique index, CHECKs and FKs), the executor's auto_insert and persist writes, through
 * the supabase client translated to SQL. Stubbed (not under test): the provider (runApiExecution - the counted spy),
 * policy, contact governance, outreach safeguard, entitlement, metrics, notifications, webhooks, action-log events.
 * Throwaway DB only; every case runs inside a rollback.
 */

jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'caiIdem'));
jest.mock('../../db/writeOwner', () => ({
  __esModule: true,
  ownedDbTable: (table: string) => require('../../db/supabaseClient').supabase.from(table),
  ownedDbRpc: (fn: string, args: Record<string, unknown>) => require('../../db/supabaseClient').supabase.rpc(fn, args),
}));
jest.mock('../../services/communityAiActionExecutorContracts', () => {
  const actual = jest.requireActual('../../services/communityAiActionExecutorContracts');
  return {
    ...actual,
    recordExecutionMetric: jest.fn(async () => undefined),
    loadHistoryMetrics: jest.fn(async () => null),
    resolveExecutionMode: jest.fn(async () => 'api'),
    // THE PROVIDER. It yields before answering, so both executions are genuinely in flight together.
    runApiExecution: jest.fn(async () => {
      await new Promise((r) => setImmediate(r));
      return { ok: true, status: 'executed', platform_id: 'urn:li:comment:(urn:li:activity:7000000000000000001,1)' };
    }),
    runRpaExecution: jest.fn(async () => ({ ok: true, status: 'executed' })),
    prepareBrowserDispatch: jest.fn(() => ({ ok: true, status: 'dispatched' })),
  };
});
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(
    () => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../services/outreachSafeguard/outreachSafeguard', () => {
  const actual = jest.requireActual('../../services/outreachSafeguard/outreachSafeguard');
  return { ...actual, checkOutreachSafeguard: jest.fn(async () => ({ allowed: true })) };
});
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/executionGuardrailService', () => ({ canExecuteAction: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/playbooks/playbookValidator', () => ({ validateActionAgainstPlaybook: jest.fn(() => ({ allowed: true })) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => ({ access_token: 'test-token' })) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn(async () => ({ success: true })) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: jest.fn() }));
jest.mock('../../../lib/security/safeFetch', () => ({
  safeFetch: jest.fn(async (url: string) => { throw new Error(`unexpected egress: ${url}`); }),
}));

import { db, inRollback } from './setup';

/* eslint-disable @typescript-eslint/no-var-requires */
const { executeAction } = require('../../services/communityAiActionExecutorRuntime');
const contracts = require('../../services/communityAiActionExecutorContracts');
/* eslint-enable @typescript-eslint/no-var-requires */

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error('community_ai_actions_idempotency_claim refuses a non-loopback W6_DB_URL');
}

/** Synthetic tenant and action ids for a disposable DB. Never production identifiers. */
const ORG = 'c1de0000-0000-4000-8000-0000000000d1';
const ACTION_A = 'c1de0000-0000-4000-8000-0000000000a1';
const ACTION_B = 'c1de0000-0000-4000-8000-0000000000b1';
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

const replyAction = (id: string) => ({
  id, tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'reply',
  target_id: 'urn:li:activity:7000000000000000001', suggested_text: 'Thanks for the thoughtful post!',
  playbook_id: null, execution_mode: 'api', risk_level: 'low', requires_human_approval: false,
});
// Exactly the reply route's executor options (pages/api/engagement/reply.ts), with the given caller key.
const routeOptions = (key: string) => ({
  source: 'manual', persist: true, auto_insert: true, idempotency_key: key, final_text: 'Thanks for the thoughtful post!',
});

const providerCalls = () => (contracts.runApiExecution as jest.Mock).mock.calls.length;
const rowsFor = async (ids: string[]) =>
  (await q(`SELECT id, idempotency_key, status FROM public.community_ai_actions WHERE organization_id=$1 AND id = ANY($2::uuid[]) ORDER BY id`,
    [ORG, ids])).rows;

async function seedTenant() {
  await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'C-18 idempotency tenant') ON CONFLICT (id) DO NOTHING`, [ORG]);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('C-18 on the real schema: the (organization_id, idempotency_key) index is the claim before the provider', () => {
  it('PRECONDITION: the partial unique index the claim relies on exists on the replayed schema', async () => {
    const r = await q(
      `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='community_ai_actions'
         AND indexname='idx_community_ai_actions_org_idempotency_key'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].indexdef).toMatch(/UNIQUE INDEX/i);
    expect(r.rows[0].indexdef).toMatch(/\(organization_id, idempotency_key\)/);
  });

  it('two concurrent auto_insert executions with the SAME key: one row, one provider call, the other IDEMPOTENCY_KEY_IN_USE', async () => {
    await inRollback(async () => {
      await seedTenant();
      const KEY = 'engagement-reply:c18-realschema-same-key';

      const results: any[] = await Promise.all([
        executeAction(replyAction(ACTION_A), true, routeOptions(KEY)),
        executeAction(replyAction(ACTION_B), true, routeOptions(KEY)),
      ]);

      // The scenario exists: exactly one request won and sent.
      const executed = results.filter((r) => r.ok === true && r.status === 'executed');
      const refused = results.filter((r) => r.status === 'skipped' && r.reason === 'IDEMPOTENCY_KEY_IN_USE');
      expect(executed).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ ok: false, error: 'IDEMPOTENCY_KEY_IN_USE' });
      // ...and the loser never reached the provider.
      expect(providerCalls()).toBe(1);

      // Exactly one row holds the key - the winner's - and it is the persisted send.
      const keyed = await q(`SELECT id, status FROM public.community_ai_actions WHERE organization_id=$1 AND idempotency_key=$2`, [ORG, KEY]);
      expect(keyed.rows).toHaveLength(1);
      expect(keyed.rows[0].status).toBe('executed');
      expect(await rowsFor([ACTION_A, ACTION_B])).toHaveLength(1);
    });
  });

  it('a LATER request with the same key (the first already sent) is refused the same way: still one provider call', async () => {
    await inRollback(async () => {
      await seedTenant();
      const KEY = 'engagement-reply:c18-realschema-later';
      const first: any = await executeAction(replyAction(ACTION_A), true, routeOptions(KEY));
      expect(first).toMatchObject({ ok: true, status: 'executed' });
      const second: any = await executeAction(replyAction(ACTION_B), true, routeOptions(KEY));
      expect(second).toMatchObject({ ok: false, status: 'skipped', reason: 'IDEMPOTENCY_KEY_IN_USE' });
      expect(providerCalls()).toBe(1);
      expect(await rowsFor([ACTION_A, ACTION_B])).toEqual([{ id: ACTION_A, idempotency_key: KEY, status: 'executed' }]);
    });
  });

  it('CONTROL: two concurrent executions with DIFFERENT keys -> two rows, two provider calls, both executed', async () => {
    await inRollback(async () => {
      await seedTenant();
      const KEY_A = 'engagement-reply:c18-realschema-key-a';
      const KEY_B = 'engagement-reply:c18-realschema-key-b';

      const results: any[] = await Promise.all([
        executeAction(replyAction(ACTION_A), true, routeOptions(KEY_A)),
        executeAction(replyAction(ACTION_B), true, routeOptions(KEY_B)),
      ]);

      expect(results.map((r) => [r.ok, r.status])).toEqual([[true, 'executed'], [true, 'executed']]);
      expect(providerCalls()).toBe(2);
      expect(await rowsFor([ACTION_A, ACTION_B])).toEqual([
        { id: ACTION_A, idempotency_key: KEY_A, status: 'executed' },
        { id: ACTION_B, idempotency_key: KEY_B, status: 'executed' },
      ]);
    });
  });

  it('CONTROL: the same key in ANOTHER organization is not a collision (the index is per organization)', async () => {
    await inRollback(async () => {
      await seedTenant();
      const ORG2 = 'c1de0000-0000-4000-8000-0000000000d2';
      await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'C-18 idempotency tenant 2') ON CONFLICT (id) DO NOTHING`, [ORG2]);
      const KEY = 'engagement-reply:c18-realschema-cross-org';
      const other = { ...replyAction(ACTION_B), tenant_id: ORG2, organization_id: ORG2 };

      const results: any[] = await Promise.all([
        executeAction(replyAction(ACTION_A), true, routeOptions(KEY)),
        executeAction(other, true, routeOptions(KEY)),
      ]);

      expect(results.map((r) => [r.ok, r.status])).toEqual([[true, 'executed'], [true, 'executed']]);
      expect(providerCalls()).toBe(2);
      const keyed = await q(`SELECT organization_id FROM public.community_ai_actions WHERE idempotency_key=$1 ORDER BY organization_id`, [KEY]);
      expect(keyed.rows.map((r: { organization_id: string }) => r.organization_id)).toEqual([ORG, ORG2]);
    });
  });
});
