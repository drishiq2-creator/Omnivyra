/**
 * G D6 C-14 (bulk = the worst case: it re-runs over the work queue). bulkEngagementService.sendReply counted every
 * non-dispatched result as 'failed_dispatch' - including a PERSIST_FAILED after the send (the reply may be posted and
 * its terminal write is missing) and an accepted-but-unconfirmed 'sent_unverified'. Now any result the shared
 * classifier (classifyResultCertainty) does not call confirmed_not_sent is 'skipped_outcome_unknown' with an honest
 * "may already have been delivered" error; a confirmed-not-sent failure stays 'failed_dispatch' (control).
 * Harness: outreachSafeguardBulkMappingD3.test.ts (stub executor, in-memory rows).
 */
interface Row { [k: string]: unknown }
const db: Record<string, Row[]> = { engagement_messages: [], engagement_threads: [], community_ai_actions: [] };
function builder(table: string) {
  const eqs: Array<[string, unknown]> = [];
  const ins: Array<[string, unknown[]]> = [];
  const rows = () => (db[table] ?? []).filter((r) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, v]) => v.includes(r[c])));
  const api: any = {
    select() { return api; }, eq(c: string, v: unknown) { eqs.push([c, v]); return api; },
    in(c: string, v: unknown[]) { ins.push([c, v]); return api; }, order() { return api; }, limit() { return api; },
    maybeSingle() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    upsert() { return Promise.resolve({ error: null }); },
    then(res: (v: unknown) => unknown) { return Promise.resolve({ data: rows(), error: null }).then(res); },
  };
  return api;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => builder(t) } }));
jest.mock('../../services/engagementThreadService', () => ({ isThreadActionable: async () => true }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: async () => undefined }));
jest.mock('../../services/playbooks/playbookService', () => ({ listPlaybooks: async () => [{ id: 'pb1', status: 'active' }] }));
jest.mock('../../services/responsePerformanceService', () => ({ recordReplyPerformance: async () => undefined }));
jest.mock('../../services/engagementOpportunityResolutionService', () => ({ resolveOpportunityByReply: async () => undefined }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: async () => undefined }));
const next: { result: unknown } = { result: null };
jest.mock('../../services/communityAiActionExecutor', () => ({ executeAction: async () => next.result }));

import { bulkReplyThreads } from '../../services/bulkEngagementService';

const ORG = 'org_bulk_c14';
beforeEach(() => {
  db.engagement_threads = [{ id: 'T', organization_id: ORG }];
  db.engagement_messages = [{ organization_id: ORG, id: 'msg_T', thread_id: 'T', platform: 'linkedin', platform_message_id: 'urn:li:dm:T',
    post_comment_id: null, message_type: 'dm', platform_created_at: '2026-01-10T00:00:00Z' }];
  db.community_ai_actions = [];
});
const run = async () => (await bulkReplyThreads(ORG, ['T'], async () => 'hello', 'u1'));

describe('C-14: bulk never counts an uncertain send as a plain failure', () => {
  it('PERSIST_FAILED after the send -> skipped_outcome_unknown (not failed_dispatch)', async () => {
    next.result = { ok: false, status: 'failed', error: 'PERSIST_FAILED', reason: 'OUTCOME_UNKNOWN', response: { persist_error: 'PERSIST_FAILED' } };
    expect((await run()).outcomes).toMatchObject({ skipped_outcome_unknown: 1, failed_dispatch: 0 });
  });
  it('PERSIST_FAILED without the reason but WITH a provider platform id (a send, older executor) -> skipped_outcome_unknown', async () => {
    next.result = { ok: false, status: 'failed', error: 'PERSIST_FAILED', platform_id: 'urn:x', response: { persist_error: 'PERSIST_FAILED' } };
    expect((await run()).outcomes).toMatchObject({ skipped_outcome_unknown: 1, failed_dispatch: 0 });
  });
  it('sent_unverified (accepted, unconfirmed) -> skipped_outcome_unknown (never counted as sent, never a plain failure)', async () => {
    next.result = { ok: true, status: 'sent_unverified', platform_id: 'urn:x' };
    expect((await run()).outcomes).toMatchObject({ skipped_outcome_unknown: 1, failed_dispatch: 0 });
  });
  it('finding 3 CONTROL: PERSIST_FAILED with no sign of a send (a pre-provider refusal) -> failed_dispatch', async () => {
    next.result = { ok: false, status: 'failed', error: 'PERSIST_FAILED', response: { persist_error: 'PERSIST_FAILED' } };
    expect((await run()).outcomes).toMatchObject({ failed_dispatch: 1, skipped_outcome_unknown: 0 });
  });
  it('C-17 / P10: the manual-simulation lane (sent_unverified + response.simulated) stays failed_dispatch, never "may have been delivered"', async () => {
    next.result = { ok: true, status: 'sent_unverified', response: { simulated: true } };
    expect((await run()).outcomes).toMatchObject({ failed_dispatch: 1, skipped_outcome_unknown: 0 });
  });
  it('CONTROL: a confirmed-not-sent provider refusal stays failed_dispatch', async () => {
    next.result = { ok: false, status: 'failed', error: 'COMMENT_REJECTED' };
    expect((await run()).outcomes).toMatchObject({ failed_dispatch: 1, skipped_outcome_unknown: 0 });
  });
});

export {};
