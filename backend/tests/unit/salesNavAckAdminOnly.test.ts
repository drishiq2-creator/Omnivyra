/**
 * SN B1 (owner brief 2026-12-08 §3/§6, gap analysis §2(b)): the LinkedIn notice acknowledgement is recorded
 * COMPANY-WIDE, so only a Company Admin OF THAT COMPANY may record it. G (ea6cfb516) B-1: a platform Super Admin has no
 * routine company-level role and is REFUSED.
 *
 * SN switch-on P2 commit 2 (CT D1 2026-12-11) - NAMED CONTRACT CHANGE: the acknowledgement is RETIRED (POST /ack -> 410
 * ACK_REPLACED_BY_AGREEMENT; the SN agreement, accepted through the TPIG flow, is the one acceptance). B1's guarantee -
 * no ordinary member and no platform Super Admin records the company-wide notice - now holds for EVERY role, the Company
 * Admin included: nothing is recorded by anyone. Was: member 403, Super Admin 403 COMPANY_ADMIN_REQUIRED, admin 200.
 * Order kept: the tenant check still comes first (a non-member learns nothing). Each case asserts its scenario EXISTS
 * (the caller passes the tenant check and the role lookup really answers that role).
 */
// P2c3 (G N-d/N-g): "nothing recorded" is asserted at the consent TABLE (helpers/consentTableProbe), not by a spy on a
// function the retired route no longer imports. Other tables delegate to the real ownedDbTable unchanged.
jest.mock('../../db/writeOwner', () =>
  require('../helpers/consentTableProbe').probeWriteOwner(jest.requireActual('../../db/writeOwner')));
import { consentTableWrites, resetConsentTableProbe } from '../helpers/consentTableProbe';
import { ackHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { SALESNAV_RESTRICTION_ACK } from '../../services/salesNav/restrictionAck';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const MEMBER_ID = '00000000-0000-4000-8000-00000000dddd';
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';

function call(body: unknown = { transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 }) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method: 'POST', query: { companyId: ORG }, body, headers: {} } as any, res };
}

function deps(userId: string, role: string | null, over: Partial<SalesNavUiDeps> = {}) {
  const requireTenant = jest.fn(async () => ({ userId } as never));
  const userCompanyRole = jest.fn(async () => ({ role: role as never, userId }));
  const d: SalesNavUiDeps = { requireTenant: requireTenant as never, userCompanyRole, legalCleared: () => true, ...over };
  return { d, requireTenant, userCompanyRole };
}

beforeEach(() => resetConsentTableProbe());

describe('POST /api/salesnav/ack is retired for EVERY role (nothing is recorded by anyone)', () => {
  it.each([
    ['an ordinary member', MEMBER_ID, 'CONTENT_CREATOR'],
    ['a platform Super Admin (G B-1)', SUPER_ID, 'SUPER_ADMIN'],
    ['the Company Admin (was the accepted control)', ADMIN_ID, 'COMPANY_ADMIN'],
    ['a user with no role answer', MEMBER_ID, null],
  ])('%s -> 410 ACK_REPLACED_BY_AGREEMENT, NOTHING recorded', async (_l, userId, role) => {
    const e = deps(userId, role);
    // the scenario EXISTS: the caller passes the tenant check and the role lookup answers that role
    expect(await e.requireTenant()).toEqual({ userId });
    expect(await e.userCompanyRole()).toEqual({ role, userId });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(410);
    expect(res._json).toEqual({ error: 'ACK_REPLACED_BY_AGREEMENT' });
    expect(consentTableWrites()).toEqual([]);
  });
  it('the legal stop does not change it: a Company Admin with the switch closed -> 410, nothing recorded', async () => {
    const e = deps(ADMIN_ID, 'COMPANY_ADMIN', { legalCleared: () => false });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(410);
    expect(consentTableWrites()).toEqual([]);
  });
  it('the tenant check still comes FIRST: a non-member is refused by it (no 410, no role read, nothing recorded)', async () => {
    const userCompanyRole = jest.fn();
    const e = deps(MEMBER_ID, null, {
      requireTenant: (async (_q: unknown, r: any) => { r.status(403).json({ error: 'NOT_A_MEMBER' }); return null; }) as never,
      userCompanyRole: userCompanyRole as never,
    });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'NOT_A_MEMBER' });
    expect(userCompanyRole).not.toHaveBeenCalled();
    expect(consentTableWrites()).toEqual([]);
  });
});
