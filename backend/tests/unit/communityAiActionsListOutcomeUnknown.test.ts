/**
 * S-5 (UI): GET /api/community-ai/actions lists a lost-response row
 * (skipped + SENT_UNVERIFIED / OUTCOME_UNKNOWN) as outcome-unknown, not as a
 * plain skip. Control: a skip for any other reason stays a plain skip.
 */
type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};

function anyQuery(table: string) {
  const q: any = {};
  for (const m of ['select', 'eq', 'in', 'is', 'gte', 'lte', 'lt', 'gt', 'order', 'limit', 'range', 'not', 'or', 'neq']) q[m] = () => q;
  q.maybeSingle = async () => ({ data: (tables[table] ?? [])[0] ?? null, error: null });
  q.single = q.maybeSingle;
  q.then = (ok: any, ko: any) => Promise.resolve({ data: (tables[table] ?? []).map((r) => ({ ...r })), error: null }).then(ok, ko);
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => anyQuery(t) } }));
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: 'org-1', organizationId: 'org-1' })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
  resolveActionRole: jest.fn(() => 'admin'),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAiBulk: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));

import actionsRoute from '../../../pages/api/community-ai/actions';

const base = { tenant_id: 'org-1', organization_id: 'org-1', platform: 'linkedin', action_type: 'like', risk_level: 'low', requires_human_approval: false };

it('lost-response skips are flagged outcome_unknown; other skips are not', async () => {
  tables.community_ai_actions = [
    { ...base, id: 'a', status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' },
    { ...base, id: 'b', status: 'skipped', skip_reason: 'SENT_UNVERIFIED' },
    { ...base, id: 'c', status: 'skipped', skip_reason: 'CONTACT_SUPPRESSED' },
  ];
  const res: any = { statusCode: 0 };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (actionsRoute as any)({ method: 'GET', headers: {}, query: {}, body: {} }, res);
  expect(res.statusCode).toBe(200);
  const byId = Object.fromEntries(res.body.skipped_actions.map((a: Row) => [a.action_id, a]));
  expect(byId.a).toMatchObject({ outcome_unknown: true, skip_reason: 'OUTCOME_UNKNOWN' });
  expect(byId.b).toMatchObject({ outcome_unknown: true });
  expect(byId.c).toMatchObject({ outcome_unknown: false, skip_reason: 'CONTACT_SUPPRESSED' });
});

it('review F-6: a reaper-mislabelled failed row and an expired-unreleased lease are flagged too (shared classifier)', async () => {
  tables.community_ai_actions = [
    { ...base, id: 'r', status: 'failed', execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED' } },
    { ...base, id: 'f', status: 'failed', execution_result: { source: 'extension', error: 'NOT_FOUND' } },
    { ...base, id: 'l', status: 'pending', execution_mode: 'browser', dispatch_lease_id: 'lease-x', dispatch_lease_expires_at: '2020-01-01T00:00:00.000Z' },
  ];
  const res: any = { statusCode: 0 };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (actionsRoute as any)({ method: 'GET', headers: {}, query: {}, body: {} }, res);
  expect(res.statusCode).toBe(200);
  const all = [...res.body.pending_actions, ...res.body.completed_actions, ...res.body.skipped_actions, ...res.body.scheduled_actions];
  const byId = Object.fromEntries(all.map((a: Row) => [a.action_id, a]));
  expect(byId.r).toMatchObject({ outcome_unknown: true, send_certainty: 'outcome_unknown' });
  expect(byId.l).toMatchObject({ outcome_unknown: true, send_certainty: 'outcome_unknown' });
  // CONTROL: a provider-refused failure is a plain failure.
  expect(byId.f).toMatchObject({ outcome_unknown: false, send_certainty: 'confirmed_not_sent' });
});
