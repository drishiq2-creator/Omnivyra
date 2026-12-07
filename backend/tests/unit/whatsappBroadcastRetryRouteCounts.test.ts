/**
 * G-S (b0fbc4dae) BLOCKING 2 follow-up: the operator's held-aware retry must report what it actually queued.
 * POST /api/whatsapp/broadcasts/[id]?action=retry answers the counts from retryFailed (failedRequeued,
 * heldRequeued, jobIds, stuckSending) instead of a bare {retried:true}; when nothing was queued the service
 * throws WhatsAppNothingToRetryError and the route answers 400 with its message (never a 200 that did nothing).
 */
const retryFailed = jest.fn();

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/whatsappAvailability', () => ({ refuseIfWhatsAppDisabled: () => false }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const api: Record<string, any> = {};
      for (const m of ['select', 'eq']) api[m] = () => api;
      api.single = async () => ({ data: { id: 'b1', company_id: 'c1' }, error: null });
      return api;
    },
  },
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'u1' }) }));
jest.mock('../../services/rbacService', () => ({
  enforceRole: async () => true,
  Role: { COMPANY_ADMIN: 'COMPANY_ADMIN', SUPER_ADMIN: 'SUPER_ADMIN' },
}));
jest.mock('../../services/whatsappBroadcastService', () => {
  class WhatsAppNothingToRetryError extends Error {}
  return {
    retryFailed: (...a: unknown[]) => retryFailed(...a),
    enqueueBroadcast: jest.fn(),
    expandRecipients: jest.fn(),
    senderAccountRefusalResponse: () => null,
    WhatsAppNothingToRetryError,
  };
});

import idRoute from '../../../pages/api/whatsapp/broadcasts/[id]';

async function call(req: Record<string, unknown>) {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: unknown) => { res.body = p; return res; };
  await (idRoute as any)({ headers: {}, body: {}, ...req }, res);
  return res;
}

beforeEach(() => retryFailed.mockReset());

it('retry answers the counts the service queued (held recipients included)', async () => {
  retryFailed.mockResolvedValue({ failedRequeued: 2, heldRequeued: 5, jobIds: ['wa-retry-b1-x-0'], stuckSending: 1 });
  const res = await call({ method: 'POST', query: { id: 'b1', action: 'retry' } });
  expect(res.statusCode).toBe(200);
  expect(res.body).toEqual({ retried: true, failedRequeued: 2, heldRequeued: 5, jobIds: ['wa-retry-b1-x-0'], stuckSending: 1 });
});

it('control: nothing to retry -> 400 with the service message, never a 200', async () => {
  retryFailed.mockRejectedValue(new Error('nothing to retry: 0 failed, 0 held (2 stuck in sending)'));
  const res = await call({ method: 'POST', query: { id: 'b1', action: 'retry' } });
  expect(res.statusCode).toBe(400);
  expect(res.body).toEqual({ error: 'nothing to retry: 0 failed, 0 held (2 stuck in sending)' });
});
