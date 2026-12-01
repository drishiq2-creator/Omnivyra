/**
 * Agent D review N-2 - the bulk outcome for each kind of outreach-safeguard answer from the executor:
 *   a refusal / a DETERMINISTIC unavailable  -> skipped_recipient_safeguard (the person's state decided it);
 *   a TRANSIENT unavailable (store unreadable) -> skipped_outcome_unknown ("could not verify", retry later).
 * The executor is a stub returning exactly what outreachRefusalExecutionResult builds (the real adapter).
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
import { outreachRefusalExecutionResult } from '../../services/outreachSafeguard/outreachSafeguard';

const ORG = 'org_bulk_n2';
beforeEach(() => {
  db.engagement_threads = [{ id: 'T', organization_id: ORG }];
  db.engagement_messages = [{ organization_id: ORG, id: 'msg_T', thread_id: 'T', platform: 'linkedin', platform_message_id: 'urn:li:dm:T',
    post_comment_id: null, message_type: 'dm', platform_created_at: '2026-01-10T00:00:00Z' }];
  db.community_ai_actions = [];
});
const unavailable = (reason: string, deterministic: boolean) =>
  outreachRefusalExecutionResult({ allowed: false, code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason, message: 'm', deterministic });
const run = async () => (await bulkReplyThreads(ORG, ['T'], async () => 'hello', 'u1')).outcomes;

describe('bulk mapping of outreach-safeguard answers (review N-2)', () => {
  it('a DETERMINISTIC unavailable (too_many_recipient_identities) is skipped_recipient_safeguard', async () => {
    next.result = unavailable('too_many_recipient_identities', true);
    expect(await run()).toMatchObject({ skipped_recipient_safeguard: 1, skipped_outcome_unknown: 0 });
  });

  it('CONTROL: a TRANSIENT unavailable (ledger_unreadable) is skipped_outcome_unknown', async () => {
    next.result = unavailable('ledger_unreadable', false);
    expect(await run()).toMatchObject({ skipped_outcome_unknown: 1, skipped_recipient_safeguard: 0 });
  });

  it('a refusal (DUPLICATE_MESSAGE) is skipped_recipient_safeguard', async () => {
    next.result = outreachRefusalExecutionResult({ allowed: false, code: 'DUPLICATE_MESSAGE', message: 'm', priorActionId: null, retryAfter: null });
    expect(await run()).toMatchObject({ skipped_recipient_safeguard: 1 });
  });
});

export {};
