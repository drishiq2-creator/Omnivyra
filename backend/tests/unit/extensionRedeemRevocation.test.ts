/**
 * G-5: a claim code minted BEFORE a revocation must not be redeemed into a fresh (post-watermark) token. The code may
 * be up to CLAIM_CODE_TTL_SECONDS old, so redeem checks the watermarks as of the start of that window.
 */
process.env.EXTENSION_SESSION_SECRET = 'test-extension-session-secret-not-production';
const mockRev: { verdict: 'active' | 'revoked' | 'user_missing' | 'unreadable'; seen: any[] } = { verdict: 'active', seen: [] };
jest.mock('@/backend/services/extensionSessionRevocation', () => ({
  checkExtensionSessionRevocation: async (s: any) => { mockRev.seen.push(s); return mockRev.verdict; },
  supabaseRevocationPorts: () => ({}),
}));
const mockRedeemed: string[] = [];
jest.mock('@/backend/services/extensionClaimCodeService', () => ({
  CLAIM_CODE_TTL_SECONDS: 60,
  peekClaimCode: async () => ({ userId: 'u-1', orgId: 'o-1' }),
  redeemClaimCode: async (c: string) => { mockRedeemed.push(c); return { userId: 'u-1', orgId: 'o-1' }; },
}));
jest.mock('@/backend/services/extensionMembershipService', () => ({ checkExtensionMembership: async () => ({ ok: true }), extensionMembershipDeniedBody: () => ({}) }));
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: () => { throw new Error('no direct reads'); } } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/extension/redeem';

async function redeem() {
  const out = { status: 0, body: undefined as any };
  const res: any = { status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; }, setHeader: () => res };
  await (handler as any)({ method: 'POST', body: { claim_code: 'abc', product: 'salesnav' }, headers: {}, query: {} }, res);
  return out;
}
beforeEach(() => { mockRev.verdict = 'active'; mockRev.seen = []; mockRedeemed.length = 0; jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

describe('redeem honours revocation watermarks (G-5)', () => {
  it('CONTROL: no revocation -> a session is issued, checked as of the start of the claim-code TTL', async () => {
    const before = Date.now();
    const r = await redeem();
    expect(r.status).toBe(200);
    expect(mockRev.seen[0]).toMatchObject({ orgId: 'o-1', userId: 'u-1', product: 'salesnav' });
    expect(mockRev.seen[0].issuedAtMs).toBeLessThanOrEqual(before - 60_000 + 50);
  });
  it('a revocation inside the code window -> 409 PAIRING_RECENTLY_REVOKED, the code is NOT consumed, no token', async () => {
    mockRev.verdict = 'revoked';
    const r = await redeem();
    expect(r).toMatchObject({ status: 409, body: { error: 'PAIRING_RECENTLY_REVOKED', retry_after_seconds: 60 } });
    expect(JSON.stringify(r.body)).not.toMatch(/session_token|hmac_secret/);
    expect(mockRedeemed).toHaveLength(0);
  });
  it('the user the code was issued to no longer exists -> 403 PAIRING_USER_INVALID (permanent, NOT "retry in 60 s"), code not consumed', async () => {
    mockRev.verdict = 'user_missing';
    const r = await redeem();
    expect(r).toMatchObject({ status: 403, body: { error: 'PAIRING_USER_INVALID' } });
    expect(r.body.retry_after_seconds).toBeUndefined();
    expect(mockRedeemed).toHaveLength(0);
  });
  it('an unreadable revocation store -> 503 retryable, the code is NOT consumed', async () => {
    mockRev.verdict = 'unreadable';
    expect(await redeem()).toMatchObject({ status: 503, body: { retryable: true } });
    expect(mockRedeemed).toHaveLength(0);
  });
});
