/**
 * Review3 R3-1 (wire contract W1): /api/extension/action-result persisted every
 * status:'failed' report as 'failed' - the retryable, "provably not sent"
 * state - even when the extension said it could not know whether the send
 * happened (a TIMEOUT after the click, a HANDLER_EXCEPTION mid-send, a lease
 * lost while the send was in progress). classifyPersistedCertainty then read
 * confirmed_not_sent and the bulk prior-send guard let the target be sent to
 * again: the double send.
 *
 * Fix: such a report (result.outcome_unknown === true, or error_code in
 * LEASE_LOST_OUTCOME_UNKNOWN | TIMEOUT | HANDLER_EXCEPTION) is persisted as
 * skipped / OUTCOME_UNKNOWN. A late result after an operator resolution treats
 * it as uncertain evidence, and that append is a CAS on updated_at.
 *
 * REAL route + REAL persistExecutionResult + REAL bulk guard + REAL late-result
 * recorder over one in-memory table whose update applies every filter.
 */
import { createHash } from 'crypto';

type Row = Record<string, any>;
const db: Record<string, Row[]> = { community_ai_actions: [] };

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const rows = () => (db[table] ??= []);
  const run = () => {
    const hits = rows().filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, JSON.parse(JSON.stringify(patch)));
    return hits;
  };
  const q: any = {
    select: () => q,
    insert: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => { const h = run(); return { data: h[0] ? JSON.parse(JSON.stringify(h[0])) : null, error: null }; },
    single: async () => { const h = run(); return { data: h[0] ? JSON.parse(JSON.stringify(h[0])) : null, error: null }; },
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run().map((r) => JSON.parse(JSON.stringify(r))), error: null })).then(ok, ko),
  };
  return q;
}
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
jest.mock('@/backend/db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));

const ORG = 'org-1';
const session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session, membership: 'active' }),
}));
jest.mock('@/backend/middleware/extensionRawBody', () => ({ withExtensionRawBody: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ recordOutcome: jest.fn() }));
jest.mock('@/backend/services/engagementOutboundMirrorService', () => ({ mirrorOutboundDmAction: jest.fn(async () => ({})) }));

import handler from '../../../pages/api/extension/action-result';
import { classifyPersistedCertainty, mayAutoResend } from '../../services/communityAiPersistedStatus';
import { refusePriorOrInFlightSend } from '../../services/bulkEngagementPriorSendGuard';
import { recordLateExtensionResultAfterResolution } from '../../services/communityAiOutcomeResolution';

const HOLDER_A = createHash('sha256').update(`lease-holder:user-1:${ORG}:nonce-A`).digest('hex').slice(0, 32);
const TARGET = 'urn:li:dm:42';
const future = () => new Date(Date.now() + 10 * 60_000).toISOString();

const seedClaimed = () => {
  db.community_ai_actions = [{
    id: 'cmd-1', organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
    action_type: 'dm', target_id: TARGET, skip_reason: null, dispatch_lease_id: 'lease-A', dispatch_lease_holder_id: HOLDER_A,
    dispatch_lease_expires_at: future(), dispatch_acknowledged_at: null, idempotency_key: null,
    execution_correlation_id: null, command_chain: null, command_chain_index: 0, execution_result: null,
    updated_at: '2026-11-28T00:00:00.000Z',
  }];
  return db.community_ai_actions[0];
};

async function report(body: Row) {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  await (handler as any)({ method: 'POST', headers: {}, body }, res);
  return res;
}

const guard = () => refusePriorOrInFlightSend({
  organizationId: ORG, userId: 'user-1', platform: 'linkedin', actionType: 'dm', targetId: TARGET, threadId: 't-1', executionMode: 'browser',
});

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('R3-1 (W1): an uncertain extension failure is OUTCOME_UNKNOWN, never failed', () => {
  it('the scenario exists: the row is claimed by this reporter, live lease (in flight; the guard blocks it now)', async () => {
    const row = seedClaimed();
    expect(classifyPersistedCertainty(row)).toBe('in_flight');
    expect(await guard()).not.toBeNull();
  });

  const UNCERTAIN: Array<[string, Row]> = [
    ['error_code TIMEOUT', { error_code: 'TIMEOUT' }],
    ['error_code LEASE_LOST_OUTCOME_UNKNOWN', { error_code: 'LEASE_LOST_OUTCOME_UNKNOWN' }],
    ['error_code HANDLER_EXCEPTION', { error_code: 'HANDLER_EXCEPTION' }],
    ['outcome_unknown: true (any code)', { error_code: 'SOMETHING_ELSE', outcome_unknown: true }],
  ];
  it.each(UNCERTAIN)('%s -> skipped/OUTCOME_UNKNOWN, classifier outcome_unknown, bulk guard blocks the target', async (_n, result) => {
    const row = seedClaimed();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { success: false, ...result } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'skipped', outcome_unknown: true, skip_reason: 'OUTCOME_UNKNOWN' });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(classifyPersistedCertainty(row)).toBe('outcome_unknown');
    expect(mayAutoResend(classifyPersistedCertainty(row))).toBe(false);
    const refused = await guard();
    expect(refused).toMatchObject({ ok: false, outcome: 'skipped_outcome_unknown' });
  });

  it('CONTROL: a plain failure code (TARGET_NOT_FOUND) is still failed, confirmed_not_sent, the guard lets the target go', async () => {
    const row = seedClaimed();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { success: false, error_code: 'TARGET_NOT_FOUND' } });
    expect(res.body).toEqual({ success: true, status: 'failed' });
    expect(row).toMatchObject({ status: 'failed', dispatch_lease_id: null });
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    expect(await guard()).toBeNull();
  });

  it('CONTROL: outcome_unknown:false with a plain code is failed (the flag must be literally true)', async () => {
    const row = seedClaimed();
    await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { error_code: 'TARGET_NOT_FOUND', outcome_unknown: false } });
    expect(row.status).toBe('failed');
  });

  it('a row persisted failed/TIMEOUT by an older build (source extension) classifies outcome_unknown and blocks the guard', async () => {
    seedClaimed();
    Object.assign(db.community_ai_actions[0], {
      status: 'failed', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
      execution_result: { ok: false, status: 'failed', source: 'extension', error: 'TIMEOUT', response: { source: 'extension', error_code: 'TIMEOUT' } },
    });
    expect(classifyPersistedCertainty(db.community_ai_actions[0])).toBe('outcome_unknown');
    expect(await guard()).toMatchObject({ ok: false });
  });
});

describe('R3-1: late result after an operator resolution', () => {
  const seedResolved = () => {
    db.community_ai_actions = [{
      id: 'cmd-1', organization_id: ORG, status: 'failed', execution_mode: 'browser', platform: 'linkedin',
      action_type: 'dm', target_id: TARGET, skip_reason: null, dispatch_lease_id: null, dispatch_lease_holder_id: null,
      dispatch_lease_expires_at: null, idempotency_key: null, execution_correlation_id: null, command_chain: null, command_chain_index: 0,
      updated_at: '2026-11-27T00:00:00.000Z',
      execution_result: {
        ok: false, status: 'failed', source: 'operator_resolution', resolution: 'not_sent', error: 'OPERATOR_CONFIRMED_NOT_SENT',
        previous: { status: 'pending', lease_id: 'lease-A', lease_holder: HOLDER_A },
      },
    }];
    return db.community_ai_actions[0];
  };

  it('a late TIMEOUT on a not_sent resolution is uncertain evidence: conflict, row outcome_unknown, guard blocks', async () => {
    const row = seedResolved();
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { error_code: 'TIMEOUT' } });
    expect(res.body).toMatchObject({ late_result_recorded: true, conflicts_with_resolution: true });
    expect(row.status).toBe('failed');
    expect(row.execution_result.late_extension_results).toEqual([expect.objectContaining({ error_code: 'TIMEOUT', outcome_unknown: true })]);
    expect(classifyPersistedCertainty(row)).toBe('outcome_unknown');
    expect(await guard()).toMatchObject({ ok: false });
  });

  it('CONTROL: a late plain failure agreeing with not_sent: no conflict, still confirmed_not_sent', async () => {
    const row = seedResolved();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { error_code: 'TARGET_NOT_FOUND' } });
    expect(res.body).toMatchObject({ late_result_recorded: true, conflicts_with_resolution: false });
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
  });

  it('two concurrent late reports read the same version: both entries survive (CAS on updated_at + one retry)', async () => {
    const row = seedResolved();
    const snapshot = JSON.parse(JSON.stringify(row));
    const base = { leaseId: 'lease-A', holderId: HOLDER_A };
    const a = await recordLateExtensionResultAfterResolution({
      ...base, row: snapshot, result: { reported_status: 'success', confirmed: true, platform_id: 'urn:li:msg:1', error_code: null },
    });
    // The second reporter read the row BEFORE the first wrote (same stale snapshot).
    const b = await recordLateExtensionResultAfterResolution({
      ...base, row: snapshot, result: { reported_status: 'failed', confirmed: false, platform_id: null, error_code: 'TIMEOUT', outcome_unknown: true },
    });
    expect(a.recorded).toBe(true);
    expect(b.recorded).toBe(true);
    const late = row.execution_result.late_extension_results;
    expect(late).toHaveLength(2);
    expect(late.map((e: Row) => e.reported_status)).toEqual(['success', 'failed']);
    expect(classifyPersistedCertainty(row)).toBe('sent_unconfirmed');
  });
});

describe('R3-1b: the post-click codes RELEASED extension builds send WITHOUT outcome_unknown are uncertain', () => {
  // verified in the extension clone (read-only): src/feat/split-packages-20261122 background/li15Worker.js writeOutcome /
  // sendToTab; platforms/linkedin/li15.js CONTENT_SCRIPT_ERROR (:466) and ALREADY_SUBMITTED (:301)
  const POST_CLICK = ['POST_SUBMIT_EVIDENCE_MISSING', 'SUBMIT_NO_ANSWER', 'TAB_TIMEOUT', 'NO_RESPONSE', 'TAB_UNREACHABLE',
    'CONTENT_SCRIPT_ERROR', 'ALREADY_SUBMITTED'];
  it.each(POST_CLICK)('%s (no flag) through the real route -> skipped/OUTCOME_UNKNOWN, outcome_unknown, guard blocks', async (code) => {
    const row = seedClaimed();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { success: false, confirmed: false, error_code: code } });
    expect(res.body).toMatchObject({ status: 'skipped', outcome_unknown: true });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    expect(classifyPersistedCertainty(row)).toBe('outcome_unknown');
    expect(await guard()).toMatchObject({ ok: false, outcome: 'skipped_outcome_unknown' });
  });
  it.each(POST_CLICK)('%s on a row an older server already stored as failed (source extension) classifies outcome_unknown', async (code) => {
    seedClaimed();
    Object.assign(db.community_ai_actions[0], {
      status: 'failed', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
      execution_result: { ok: false, status: 'failed', source: 'extension', error: code, response: { source: 'extension', error_code: code } },
    });
    expect(classifyPersistedCertainty(db.community_ai_actions[0])).toBe('outcome_unknown');
    expect(await guard()).toMatchObject({ ok: false });
  });
  it.each(['COMPOSER_NOT_FOUND', 'TARGET_NOT_ACTIONABLE', 'SUBMIT_NOT_AVAILABLE'])('CONTROL: pre-click %s stays failed / confirmed_not_sent', async (code) => {
    const row = seedClaimed();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { success: false, error_code: code } });
    expect(res.body).toEqual({ success: true, status: 'failed' });
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    expect(await guard()).toBeNull();
  });
});
