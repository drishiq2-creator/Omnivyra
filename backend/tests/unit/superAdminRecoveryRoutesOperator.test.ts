/**
 * Workstream D review of the two operator recovery routes:
 *   POST /api/super-admin/community-ai/resolve-outcome
 *   POST /api/super-admin/salesnav/reconcile-page
 *
 * Finding (fixed): both attributed the decision to SYSTEM_USER_ID when the authorised principal carried no userId
 * (`guard.principal.userId || SYSTEM_USER_ID`). The audit row written FIRST then named the system, not the operator,
 * and salesnav_run_lease_reconcile recorded reconciled_by = the system user: an operator decision that names no
 * operator. Now an unresolved operator is refused 403 OPERATOR_UNRESOLVED before anything is read or written.
 *
 * Also pinned: the order rate limit -> capability (step-up is the capability's default) -> platform write authority
 * -> operator -> service, and the tenant (organization_id from the body) reaching the service unchanged.
 */
const mockOrder: string[] = [];
const mockCapability = jest.fn(async (..._a: unknown[]): Promise<any> => { mockOrder.push('capability'); return { ok: true, principal: { userId: OPERATOR, organizations: [] } }; });
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => mockCapability(...a) }));
const mockPlatform = jest.fn(async (..._a: unknown[]) => { mockOrder.push('platform'); return true; });
jest.mock('../../security/platformWriteAuthority', () => ({ enforcePlatformWriteAuthority: (...a: unknown[]) => mockPlatform(...a) }));
const mockRate = jest.fn(async (..._a: unknown[]) => { mockOrder.push('rate'); return true; });
jest.mock('../../services/requestAccessService', () => ({ requireAdminRateLimit: (...a: unknown[]) => mockRate(...a) }));
const mockAudit = jest.fn(async (..._a: unknown[]) => ({ ok: true }));
jest.mock('../../services/auditActorService', () => ({ SYSTEM_USER_ID: '00000000-0000-0000-0000-000000000000', insertAuditLogStrict: (...a: unknown[]) => mockAudit(...a) }));
const mockResolve = jest.fn(async (input: any) => { mockOrder.push('service'); await input.beforeWrite?.({ resolution: 'not_sent', status: 'failed', previous: {}, platformId: null }); return { status: 'resolved' }; });
jest.mock('../../services/communityAiOutcomeResolution', () => ({ resolveOutcomeUnknownAction: (i: unknown) => mockResolve(i) }));
const mockReconcile = jest.fn(async (input: any) => { mockOrder.push('service'); await input.beforeWrite?.({ resolution: 'confirmed_not_sent', previous: {} }); return { status: 'applied', outcome: 'cleared', generation: 2, previous: {} }; });
jest.mock('../../services/salesNav/pageReconciliation', () => ({ reconcileUncertainRunPage: (i: unknown) => mockReconcile(i) }));
jest.mock('../../services/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import resolveOutcome from '../../../pages/api/super-admin/community-ai/resolve-outcome';
import reconcilePage from '../../../pages/api/super-admin/salesnav/reconcile-page';
import { PUBLISH_RECOVERY_MANAGE, STEP_UP_REQUIRED_CAPABILITIES } from '../../../shared/contracts/security/SecurityCapabilities';

const OPERATOR = '00000000-0000-4000-8000-0000000000aa';
const ORG = '11111111-1111-4111-8111-111111111111';
async function post(route: unknown, body: unknown) {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  await (route as any)({ method: 'POST', headers: {}, body }, res);
  return res;
}
const ROUTES: Array<[string, unknown, Record<string, unknown>, jest.Mock]> = [
  ['resolve-outcome', resolveOutcome, { organization_id: ORG, action_id: 'a-1', lease_id: 'l-1', resolution: 'not_sent', note: 'checked the platform' }, mockResolve],
  ['reconcile-page', reconcilePage, { organization_id: ORG, run_id: 'r-1', page_index: 0, expected_generation: 1, resolution: 'confirmed_not_sent', note: 'checked the run, nothing imported' }, mockReconcile],
];

beforeEach(() => {
  mockOrder.length = 0;
  for (const m of [mockCapability, mockPlatform, mockRate, mockAudit, mockResolve, mockReconcile]) m.mockClear();
});

describe.each(ROUTES)('%s', (_name, route, body, service) => {
  it('CONTROL: a resolved operator reaches the service, as the actor, for exactly the body tenant; audit names the operator', async () => {
    const res = await post(route, body);
    expect(res.statusCode).toBe(200);
    expect(mockOrder).toEqual(['rate', 'capability', 'platform', 'service']);
    expect(service).toHaveBeenCalledTimes(1);
    expect(service.mock.calls[0][0]).toMatchObject({ organizationId: ORG, actorUserId: OPERATOR });
    expect(mockAudit).toHaveBeenCalled();
    expect((mockAudit.mock.calls[0] as any[])[0]).toMatchObject({ actorUserId: OPERATOR, companyId: ORG });
    expect((mockCapability.mock.calls[0] as any[])[2]).toMatchObject({ capability: PUBLISH_RECOVERY_MANAGE });
  });

  it.each([[''], [undefined], [null]])('a principal with userId %p is refused 403 OPERATOR_UNRESOLVED: nothing read, nothing audited as the system', async (uid) => {
    mockCapability.mockImplementationOnce(async () => { mockOrder.push('capability'); return { ok: true, principal: { userId: uid, organizations: [] } }; });
    const res = await post(route, body);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'OPERATOR_UNRESOLVED' });
    expect(service).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('a refused capability or platform authority stops before the service', async () => {
    mockCapability.mockImplementationOnce(async () => ({ ok: false }));
    await post(route, body);
    mockPlatform.mockImplementationOnce(async () => false);
    await post(route, body);
    expect(service).not.toHaveBeenCalled();
  });

  it('no implicit tenant: a body without organization_id is a 400 before authorisation', async () => {
    const res = await post(route, { ...body, organization_id: undefined });
    expect(res.statusCode).toBe(400);
    expect(mockCapability).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
  });
});

it('the shared capability requires step-up by default (neither route opts out)', () => {
  expect(STEP_UP_REQUIRED_CAPABILITIES).toContain(PUBLISH_RECOVERY_MANAGE);
});
