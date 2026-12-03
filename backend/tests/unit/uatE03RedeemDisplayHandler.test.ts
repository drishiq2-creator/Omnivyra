/**
 * RC7 / UAT-03 (G W-4 / WM3): the redeem HANDLER sends the display names of the CLAIM's own (user, org) - the pair the
 * claim code was issued to - whatever the request body says. A body naming another tenant's org / user is ignored.
 */
process.env.EXTENSION_SESSION_SECRET = 'test-extension-session-secret-not-production';
jest.mock('@/backend/services/extensionSessionRevocation', () => ({
  checkExtensionSessionRevocation: async () => 'active',
  supabaseRevocationPorts: () => ({}),
}));
jest.mock('@/backend/services/extensionClaimCodeService', () => ({
  CLAIM_CODE_TTL_SECONDS: 60,
  peekClaimCode: async () => ({ userId: 'u-1', orgId: 'o-1' }),
  redeemClaimCode: async () => ({ userId: 'u-1', orgId: 'o-1' }),
}));
jest.mock('@/backend/services/extensionMembershipService', () => ({ checkExtensionMembership: async () => ({ ok: true }), extensionMembershipDeniedBody: () => ({}) }));
const mockRows: Record<string, Array<Record<string, unknown>>> = {
  companies: [{ id: 'o-1', name: 'Claim Co' }, { id: 'o-2', name: 'Other Tenant' }],
  users: [{ id: 'u-1', name: 'Claim User' }, { id: 'u-2', name: 'Other User' }],
};
jest.mock('@/backend/db/supabaseClient', () => ({
  supabase: {
    from: (t: string) => {
      const f: Array<[string, unknown]> = [];
      const q: any = { select: () => q, eq: (c: string, v: unknown) => { f.push([c, v]); return q; },
        maybeSingle: async () => ({ data: (mockRows[t] ?? []).find((r) => f.every(([c, v]) => r[c] === v)) ?? null, error: null }) };
      return q;
    },
  },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/extension/redeem';

async function redeem(body: Record<string, unknown>) {
  const out = { status: 0, body: undefined as any };
  const res: any = { status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; }, setHeader: () => res };
  await (handler as any)({ method: 'POST', body: { claim_code: 'abc', ...body }, headers: {}, query: {} }, res);
  return out;
}

it('CONTROL: the claim\'s own names', async () => {
  const r = await redeem({});
  expect(r.status).toBe(200);
  expect(r.body.data.display).toEqual({ company_name: 'Claim Co', user_name: 'Claim User' });
});
it('a body naming ANOTHER tenant (org_id / user_id, camelCase too) still gets only the claim\'s own names', async () => {
  const r = await redeem({ org_id: 'o-2', user_id: 'u-2', orgId: 'o-2', userId: 'u-2', organization_id: 'o-2' });
  expect(r.status).toBe(200);
  expect(r.body.data.display).toEqual({ company_name: 'Claim Co', user_name: 'Claim User' });
  expect(JSON.stringify(r.body)).not.toMatch(/Other Tenant|Other User/);
});
