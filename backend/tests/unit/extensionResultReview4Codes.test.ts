/**
 * Review4 wire-contract codes on POST /api/extension/action-result (W1):
 *   F-5  TAB_NOT_DELIVERED (new builds: the submit provably never reached the tab) is definite ('failed');
 *        TAB_UNREACHABLE (ambiguous) stays uncertain.
 *   F-6  NO_RESULT (the handler ran and returned nothing; released builds send it
 *        without outcome_unknown) is uncertain: skipped / OUTCOME_UNKNOWN, never failed.
 * REAL route + REAL persistExecutionResult + REAL classifier + REAL bulk guard over
 * one in-memory table whose update applies every filter (harness as in
 * extensionResultOutcomeUnknownR3_1.test.ts).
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
import { refusePriorOrInFlightSend } from '../../services/bulkEngagementPriorSendGuard';
import {
  classifyPersistedCertainty, EXTENSION_DEFINITE_NOT_DELIVERED_CODE, EXTENSION_UNCERTAIN_ERROR_CODES,
} from '../../services/communityAiPersistedStatus';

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


const reportCode = (code: string, extra: Row = {}) =>
  report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { success: false, confirmed: false, error_code: code, ...extra } });

describe('F-6: NO_RESULT is uncertain (released builds send it without the flag)', () => {
  it('the scenario exists: a claimed row of this reporter', () => {
    expect(seedClaimed()).toMatchObject({ status: 'pending', dispatch_lease_id: 'lease-A' });
  });
  it('NO_RESULT (no flag) through the real route -> skipped/OUTCOME_UNKNOWN, outcome_unknown, guard blocks', async () => {
    const row = seedClaimed();
    const res = await reportCode('NO_RESULT');
    expect(res.body).toMatchObject({ status: 'skipped', outcome_unknown: true });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    expect(classifyPersistedCertainty(row)).toBe('outcome_unknown');
    expect(await guard()).toMatchObject({ ok: false, outcome: 'skipped_outcome_unknown' });
  });
  it('NO_RESULT + outcome_unknown:true (new builds, write) -> skipped/OUTCOME_UNKNOWN', async () => {
    const row = seedClaimed();
    await reportCode('NO_RESULT', { outcome_unknown: true });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
  });
  it('CONTROL: a plain failure code (NO_HANDLER: nothing ran) is still failed, confirmed_not_sent, guard lets the target go', async () => {
    const row = seedClaimed();
    const res = await reportCode('NO_HANDLER');
    expect(res.body).toEqual({ success: true, status: 'failed' });
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    expect(await guard()).toBeNull();
  });
});

describe('F-5: TAB_NOT_DELIVERED (provably undelivered, new builds) is definite; TAB_UNREACHABLE stays uncertain', () => {
  it('TAB_NOT_DELIVERED + clicked:false, no flag -> failed, confirmed_not_sent, guard lets the target go', async () => {
    expect(EXTENSION_DEFINITE_NOT_DELIVERED_CODE).toBe('TAB_NOT_DELIVERED');
    expect(EXTENSION_UNCERTAIN_ERROR_CODES.has(EXTENSION_DEFINITE_NOT_DELIVERED_CODE)).toBe(false);
    const row = seedClaimed();
    const res = await reportCode('TAB_NOT_DELIVERED', { clicked: false });
    expect(res.body).toEqual({ success: true, status: 'failed' });
    expect(row).toMatchObject({ status: 'failed', dispatch_lease_id: null });
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    expect(await guard()).toBeNull();
  });
  it('CONTROL: TAB_UNREACHABLE (released builds: ambiguous, possibly after delivery) stays uncertain', async () => {
    const row = seedClaimed();
    const res = await reportCode('TAB_UNREACHABLE', { clicked: false });
    expect(res.body).toMatchObject({ status: 'skipped', outcome_unknown: true });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    expect(classifyPersistedCertainty(row)).toBe('outcome_unknown');
  });
  it('CONTROL: TAB_NOT_DELIVERED WITH outcome_unknown:true is still uncertain (the flag always wins)', async () => {
    const row = seedClaimed();
    await reportCode('TAB_NOT_DELIVERED', { outcome_unknown: true });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
  });
});
