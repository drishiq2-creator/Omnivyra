/**
 * Review F-1 (R1 was incomplete): every platform connector caught its own
 * errors into `{ success:false, error }`, so a transport failure / 5xx / an
 * unreadable or empty reply AFTER the write request was sent was classified
 * 'failed' -> confirmed_not_sent -> API->browser fallback = a SECOND send.
 *
 * These tests drive the REAL connectors (linkedin, facebook, youtube) through
 * the real executor with only `fetch` mocked. Each ambiguous case asserts the
 * write request was actually issued (the scenario exists) before asserting the
 * executor answered skipped/OUTCOME_UNKNOWN with no browser fallback.
 * CONTROL: a readable 4xx provider refusal (422 / 403 / 429) is still 'failed'
 * and still falls back to the browser where the caller allows it.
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

type Reply = { status: number; body?: string; bodyThrows?: boolean } | { reject: string };
type Call = { url: string; method: string };

let calls: Call[] = [];
/** fetch double: answers each request from `script` in order; records every request issued. */
function scriptFetch(script: Reply[]) {
  calls = [];
  const queue = [...script];
  (global as any).fetch = jest.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), method: String(init?.method || 'GET') });
    const next = queue.shift();
    if (!next) throw new Error('unexpected fetch');
    if ('reject' in next) throw new Error(next.reject);
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      text: async () => {
        if (next.bodyThrows) throw new Error('terminated: other side closed');
        return next.body ?? '';
      },
      json: async () => {
        if (next.bodyThrows) throw new Error('terminated: other side closed');
        return JSON.parse(next.body ?? '');
      },
    };
  });
}

const USERINFO_OK: Reply = { status: 200, body: JSON.stringify({ sub: 'member-1' }) };

const linkedinReply = () => ({
  id: 'action-1', tenant_id: 'tenant-1', organization_id: 'org-1', platform: 'linkedin',
  action_type: 'reply' as const, target_id: 'urn:li:activity:1', suggested_text: 'thanks!',
  playbook_id: null, execution_mode: 'api' as const,
});
const facebookReply = () => ({ ...linkedinReply(), platform: 'facebook', target_id: 'fb-post-1' });
const youtubeReply = () => ({ ...linkedinReply(), platform: 'youtube', target_id: 'yt-comment-1' });

const run = (action: any) => executeAction(action, true, { source: 'manual', notify: false, webhook: false });

const writeCalls = () => calls.filter((c) => c.method === 'POST');

function expectOutcomeUnknownNoFallback(result: any) {
  expect(result.ok).toBe(false);
  expect(result.status).toBe('skipped');
  expect(result.reason).toBe('OUTCOME_UNKNOWN');
  expect(result.execution_mode).toBe('api');
  expect(result.response?.fallback_from).toBeUndefined();
  expect(result.response?.fallback_refused).toBe('API_OUTCOME_UNKNOWN');
}

describe('F-1: real LinkedIn connector, ambiguous outcome after the write was sent', () => {
  it('socket rejected after the comment POST was issued -> OUTCOME_UNKNOWN, no browser fallback', async () => {
    scriptFetch([USERINFO_OK, { reject: 'socket hang up' }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(1);
    expect(writeCalls()[0].url).toContain('/socialActions/');
    expectOutcomeUnknownNoFallback(result);
    expect(result.response?.connector_response?.outcome_unknown).toBe(true);
  });

  it.each([502, 504, 500, 408])('HTTP %s on the comment POST -> OUTCOME_UNKNOWN, no fallback', async (status) => {
    scriptFetch([USERINFO_OK, { status, body: '<html>gateway</html>' }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(1);
    expectOutcomeUnknownNoFallback(result);
    expect(result.response?.http_status).toBe(status);
  });

  it('empty 2xx body -> OUTCOME_UNKNOWN (neither the write nor its absence is proven)', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: '' }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(1);
    expectOutcomeUnknownNoFallback(result);
  });

  it('unreadable reply body after a 201 -> OUTCOME_UNKNOWN', async () => {
    scriptFetch([USERINFO_OK, { status: 201, bodyThrows: true }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(1);
    expectOutcomeUnknownNoFallback(result);
  });

  it('conservative: a 503 on the pre-write userinfo lookup is held as unknown (documented)', async () => {
    scriptFetch([{ status: 503, body: '' }]);
    const result = await run(linkedinReply());
    expect(calls).toHaveLength(1);
    expect(writeCalls()).toHaveLength(0);
    expectOutcomeUnknownNoFallback(result);
  });
});

describe('F-1 CONTROL: a definite provider refusal is still failed and still falls back', () => {
  it.each([422, 403, 429])('LinkedIn HTTP %s with a provider error body -> failed -> browser fallback', async (status) => {
    scriptFetch([USERINFO_OK, { status, body: JSON.stringify({ message: `refused ${status}` }) }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(1);
    expect(result.status).toBe('dispatched');
    expect(result.execution_mode).toBe('browser');
    expect(result.response?.fallback_from).toBe('api');
    expect(result.response?.api_error).toBe(`refused ${status}`);
  });

  it('LinkedIn 401 on the userinfo lookup (pre-write refusal) -> failed -> fallback; no write issued', async () => {
    scriptFetch([{ status: 401, body: JSON.stringify({ message: 'expired' }) }]);
    const result = await run(linkedinReply());
    expect(writeCalls()).toHaveLength(0);
    expect(result.status).toBe('dispatched');
    expect(result.response?.fallback_from).toBe('api');
  });

  it('LinkedIn 201 with a body -> executed (the success path is unchanged)', async () => {
    scriptFetch([USERINFO_OK, { status: 201, body: JSON.stringify({ id: 'urn:li:comment:(urn:li:activity:1,9)' }) }]);
    const result = await run(linkedinReply());
    expect(result.ok).toBe(true);
    expect(result.status).toBe('executed');
    expect(result.platform_id).toBe('urn:li:comment:(urn:li:activity:1,9)');
  });
});

describe('F-1: real Facebook and YouTube connectors', () => {
  it('Facebook 502 after the comment POST -> OUTCOME_UNKNOWN, no fallback', async () => {
    scriptFetch([{ status: 502, body: 'Bad Gateway' }]);
    const result = await run(facebookReply());
    expect(writeCalls()).toHaveLength(1);
    expect(writeCalls()[0].url).toContain('graph.facebook.com');
    expectOutcomeUnknownNoFallback(result);
  });

  it('Facebook socket reject -> OUTCOME_UNKNOWN', async () => {
    scriptFetch([{ reject: 'ECONNRESET' }]);
    const result = await run(facebookReply());
    expect(writeCalls()).toHaveLength(1);
    expectOutcomeUnknownNoFallback(result);
  });

  it('CONTROL: Facebook 400 with a Graph error body -> failed -> fallback', async () => {
    scriptFetch([{ status: 400, body: JSON.stringify({ error: { message: 'Invalid parameter' } }) }]);
    const result = await run(facebookReply());
    expect(result.status).toBe('dispatched');
    expect(result.response?.api_error).toBe('Invalid parameter');
  });

  it('YouTube socket reject (the connector had no catch at all) -> OUTCOME_UNKNOWN', async () => {
    scriptFetch([{ reject: 'socket hang up' }]);
    const result = await run(youtubeReply());
    expect(writeCalls()).toHaveLength(1);
    expectOutcomeUnknownNoFallback(result);
  });

  it('YouTube 504 -> OUTCOME_UNKNOWN; CONTROL 403 -> failed + fallback', async () => {
    scriptFetch([{ status: 504, body: '' }]);
    expectOutcomeUnknownNoFallback(await run(youtubeReply()));
    scriptFetch([{ status: 403, body: JSON.stringify({ error: { message: 'forbidden' } }) }]);
    const refused = await run(youtubeReply());
    expect(refused.status).toBe('dispatched');
    expect(refused.response?.api_error).toBe('forbidden');
  });
});

// ── G pass (a) round 3 B-2: a token that cannot be READ is the pre-send 'credentials' gate (no fallback, no call) ──
describe('round 3 B-2: real executor, the token store cannot answer', () => {
  const { getToken } = require('../../services/platformTokenService');
  afterEach(() => { (getToken as jest.Mock).mockImplementation(async () => ({ access_token: 'test-token' })); });

  it('CRITICAL: api mode + getToken throws -> CREDENTIALS_UNAVAILABLE (non-terminal blocked), NO browser fallback, no provider call', async () => {
    scriptFetch([]);
    (getToken as jest.Mock).mockImplementation(async () => { const e = new Error('expired'); e.name = 'TokenTemporarilyUnavailableError'; throw e; });
    const result: any = await run(linkedinReply());
    expect(result).toMatchObject({ ok: false, status: 'blocked', reason: 'CREDENTIALS_UNAVAILABLE' });
    expect(result.response?.pre_send_unavailable).toBe('credentials');
    expect(result.response?.fallback_from).toBeUndefined();
    expect(result.status).not.toBe('dispatched');
    expect(calls).toEqual([]);
  });
  it('CRITICAL: NO declared mode + getToken throws -> CREDENTIALS_UNAVAILABLE, never re-routed to browser', async () => {
    scriptFetch([]);
    (getToken as jest.Mock).mockImplementation(async () => { throw new Error('read failed'); });
    const result: any = await run({ ...linkedinReply(), execution_mode: null });
    expect(result).toMatchObject({ ok: false, status: 'blocked', reason: 'CREDENTIALS_UNAVAILABLE' });
    expect(result.status).not.toBe('dispatched');
  });
  it('CONTROL: a genuine "no token" (null) in api mode is still PLATFORM_NOT_CONNECTED', async () => {
    scriptFetch([]);
    (getToken as jest.Mock).mockImplementation(async () => null);
    const result: any = await run({ ...linkedinReply() });
    expect(JSON.stringify(result)).toContain('PLATFORM_NOT_CONNECTED');
  });
});

// ── G pass (a) round 4 SAFETY: a refused X DM is never retried through the browser (consent gate bypass) ──
describe('round 4 SAFETY: X DMs only through the API consent gate', () => {
  const xDm = (over: Record<string, unknown> = {}) => ({
    id: 'action-dm', tenant_id: 'tenant-1', organization_id: 'org-1', platform: 'x', action_type: 'dm' as const,
    target_id: '777-1001', suggested_text: 'hello', playbook_id: null, execution_mode: 'api' as const, ...over,
  });
  it('CRITICAL: the connector REFUSES the DM (closed conversation / unknown token owner) + manual source -> NO browser dispatch', async () => {
    scriptFetch([]);
    const result: any = await run(xDm());
    expect(result.ok).toBe(false);
    expect(result.status).not.toBe('dispatched');
    expect(result.response?.fallback_from).toBeUndefined();
    expect(result.response?.fallback_refused).toBe('X_DM_CONSENT_GATE');
    expect(writeCalls()).toEqual([]);
  });
  it('CRITICAL: an X DM declared browser (or rpa / manual) is refused before the send boundary: X_DM_API_ONLY, nothing dispatched', async () => {
    for (const mode of ['browser', 'manual'] as const) {
      scriptFetch([]);
      const result: any = await run(xDm({ execution_mode: mode }));
      expect(result).toMatchObject({ ok: false, status: 'failed', error: 'X_DM_API_ONLY' });
      expect(result.status).not.toBe('dispatched');
    }
    // rpa without a permitting playbook is refused even earlier (PLAYBOOK_REQUIRED): also never dispatched.
    const rpa: any = await run(xDm({ execution_mode: 'rpa' }));
    expect(rpa).toMatchObject({ ok: false, status: 'failed' });
    expect(rpa.status).not.toBe('dispatched');
  });
  it('round 5 item 1: every X alias is covered (normalizePlatform): platform "tw" / "twitter/x" declared browser -> X_DM_API_ONLY', async () => {
    for (const platform of ['tw', 'twitter/x', 'Twitter']) {
      scriptFetch([]);
      const result: any = await run(xDm({ platform, execution_mode: 'browser' }));
      expect(result).toMatchObject({ ok: false, status: 'failed', error: 'X_DM_API_ONLY' });
    }
  });
  it('round 5 item 3: X_DM_API_ONLY is decided BEFORE the entitlement reservation (no claim is opened)', async () => {
    const { entitlementCalls } = require('../helpers/entitlementDoubles');
    const before = entitlementCalls.decide.length;
    scriptFetch([]);
    const result: any = await run(xDm({ execution_mode: 'browser' }));
    expect(result.error).toBe('X_DM_API_ONLY');
    expect(entitlementCalls.decide.length).toBe(before); // decideEntitlement (the reservation) was never asked
  });
  it('round 6 NB-3: X_DM_API_ONLY is decided BEFORE the outreach safeguard (which reserves the send for the recipient)', async () => {
    const safeguard = require('../../services/outreachSafeguard/outreachSafeguard');
    const spy = jest.spyOn(safeguard, 'checkOutreachSafeguard');
    scriptFetch([]);
    const result: any = await run(xDm({ execution_mode: 'browser' }));
    expect(result.error).toBe('X_DM_API_ONLY');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('CONTROL: a refused LinkedIn reply still falls back to the browser (unchanged)', async () => {
    scriptFetch([USERINFO_OK, { status: 422, body: JSON.stringify({ message: 'bad' }) }]);
    const result: any = await run(linkedinReply());
    expect(result.response?.fallback_from).toBe('api');
  });
});

describe('round 6 NB-8: one DM action-type list', () => {
  it('buildDmCommandChain and the X API-only rule share DM_ACTION_TYPES', () => {
    const contracts = require('../../services/communityAiActionExecutorContracts');
    expect([...contracts.DM_ACTION_TYPES]).toEqual(['dm']);
    const fs = require('fs'); const path = require('path');
    const runtime: string = fs.readFileSync(path.join(__dirname, '../../services/communityAiActionExecutorRuntime.ts'), 'utf8');
    const contractsSrc: string = fs.readFileSync(path.join(__dirname, '../../services/communityAiActionExecutorContracts.ts'), 'utf8');
    expect(runtime).toMatch(/normalizePlatform\(action\.platform\) === 'twitter' && isDmActionType\(action\.action_type\)/);
    expect(contractsSrc).toMatch(/if \(!isDmActionType\(actionType\)\) return null;/);
    // round 6 short G item 3: the connector's DM branch uses the same list; the only definition is dmActionTypes.ts
    const connector: string = fs.readFileSync(path.join(__dirname, '../../services/platformConnectors/twitterConnector.ts'), 'utf8');
    expect(connector).toMatch(/if \(isDmActionType\(action\.action_type\)\)/);
    expect(connector).not.toMatch(/action_type === 'dm'/);
    expect(contractsSrc).not.toMatch(/new Set\(\['dm'\]\)/);
  });
});
