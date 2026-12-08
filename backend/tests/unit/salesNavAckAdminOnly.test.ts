/**
 * SN B1 (owner brief 2026-12-08 §3/§6, gap analysis §2(b)): the LinkedIn notice acknowledgement is recorded
 * COMPANY-WIDE, so only a Company Admin OF THAT COMPANY may record it. G (ea6cfb516) B-1: a platform Super Admin has no
 * routine company-level role (brief §2/§3/§6) and is REFUSED - the allocation convention does not apply to agreements.
 * Ordinary users must not accept company-level notices.
 *
 * Order: tenant check -> admin check -> legal stop -> write. Each refusal asserts its scenario EXISTS first (the caller
 * passes the tenant check and the role lookup really answers a member role) and has an accepted control.
 */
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
  const recordAck = jest.fn(async () => ({ acceptedVersion: SALESNAV_RESTRICTION_ACK.version }));
  const requireTenant = jest.fn(async () => ({ userId } as never));
  const userCompanyRole = jest.fn(async () => ({ role: role as never, userId }));
  const d: SalesNavUiDeps = { requireTenant: requireTenant as never, userCompanyRole, legalCleared: () => true, recordAck: recordAck as never, ...over };
  return { d, recordAck, requireTenant, userCompanyRole };
}

describe('POST /api/salesnav/ack: Company Admin only', () => {
  it('an ordinary member -> 403, NOTHING recorded', async () => {
    const e = deps(MEMBER_ID, 'CONTENT_CREATOR');
    // the scenario EXISTS: the member passes the tenant check and really holds a member role in this company
    expect(await e.requireTenant()).toEqual({ userId: MEMBER_ID });
    expect(await e.userCompanyRole()).toEqual({ role: 'CONTENT_CREATOR', userId: MEMBER_ID });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'ALLOWANCE_ADMIN_REQUIRED' });
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('a role in the request body is ignored (a member claiming COMPANY_ADMIN is still refused)', async () => {
    const e = deps(MEMBER_ID, 'CONTENT_CREATOR');
    const { req, res } = call({ transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256, role: 'COMPANY_ADMIN' });
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('CONTROL: a Company Admin -> 200, recorded for the company by THAT admin', async () => {
    const e = deps(ADMIN_ID, 'COMPANY_ADMIN');
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(200);
    expect(e.recordAck).toHaveBeenCalledTimes(1);
    expect((e.recordAck.mock.calls[0] as unknown[])[0]).toEqual({ organizationId: ORG, initiatedBy: ADMIN_ID });
  });

  it('G B-1 RED-FIRST: a platform Super Admin -> 403 COMPANY_ADMIN_REQUIRED, NOTHING recorded (no routine company-level role)', async () => {
    const e = deps(SUPER_ID, 'SUPER_ADMIN');
    expect(await e.userCompanyRole()).toEqual({ role: 'SUPER_ADMIN', userId: SUPER_ID });   // the scenario exists
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'COMPANY_ADMIN_REQUIRED' });
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('G B-1 probe P2 (adopted, inverted): a Super Admin with NO membership (TenantGuard bypass) -> 403 through the REAL recorder, no row written', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { recordSalesNavAck } = require('../../services/salesNav/restrictionAck');
    const written: unknown[] = [];
    const finalNotice = { version: SALESNAV_RESTRICTION_ACK.version, status: 'final', textSha256: SALESNAV_RESTRICTION_ACK.textSha256 };
    const { req, res } = call({ transport: 'extension', shownVersion: finalNotice.version, shownTextSha256: finalNotice.textSha256 });
    const recordAck = jest.fn((ctx: unknown, input: unknown) => recordSalesNavAck(ctx, input, {
      notice: finalNotice, record: (async (row: unknown) => { written.push(row); return { id: 'x' }; }) as never,
    }));
    await ackHandler(req, res, {
      // what requireTenantAccess returns for a platform Super Admin (TenantGuard.ts:257 bypass, no membership)
      requireTenant: (async () => ({ userId: SUPER_ID, organizationId: ORG, role: null, bypass: true, isPlatformSuperAdmin: true })) as never,
      userCompanyRole: async () => ({ role: 'SUPER_ADMIN' as never, userId: SUPER_ID }),
      legalCleared: () => true,
      recordAck: recordAck as never,
    });
    expect(res._status).toBe(403);
    expect(recordAck).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });

  it('the role lookup THROWS -> refused (503 ROLE_UNREADABLE), nothing recorded', async () => {
    const e = deps(ADMIN_ID, 'COMPANY_ADMIN', { userCompanyRole: async () => { throw new Error('roles down'); } });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(503);
    expect(res._json).toEqual({ error: 'ROLE_UNREADABLE' });
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('order: the tenant check answers first - the role is never read for a non-member', async () => {
    const e = deps(MEMBER_ID, 'COMPANY_ADMIN', {
      requireTenant: (async (_q: unknown, r: any) => { r.status(403).json({ error: 'COMPANY_ACCESS_DENIED' }); return null; }) as never,
    });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._json).toEqual({ error: 'COMPANY_ACCESS_DENIED' });
    expect(e.userCompanyRole).not.toHaveBeenCalled();
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('order: the admin check answers BEFORE the legal stop (a member under the stop gets the admin refusal)', async () => {
    const e = deps(MEMBER_ID, 'CONTENT_CREATOR', { legalCleared: () => false });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'ALLOWANCE_ADMIN_REQUIRED' });
    expect(e.recordAck).not.toHaveBeenCalled();
  });

  it('CONTROL: the legal stop still refuses a Company Admin when not cleared (fixed body, nothing recorded)', async () => {
    const e = deps(ADMIN_ID, 'COMPANY_ADMIN', { legalCleared: () => false });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });
    expect(e.recordAck).not.toHaveBeenCalled();
  });
});
