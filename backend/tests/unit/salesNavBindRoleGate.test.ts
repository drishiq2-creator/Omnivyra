/**
 * SN B1 (owner brief 2026-12-08 §3/§6, gap analysis §2(b)): ONLY a Company Admin initiates adding a Sales Navigator
 * account. POST /api/salesnav/bind (the extension attests the member it is signed in as) therefore binds only when the
 * caller - the VERIFIED extension session's user, in the session's company - is a COMPANY_ADMIN of that company, OR
 * holds a live account invitation for themselves (B2 adds invitations; until then the seam answers false).
 *
 * Order: signature (auth) -> legal stop -> role gate -> bind. Fail closed: an unreadable role is a refusal. The
 * refusal body is fixed (no member, binding or role state).
 *
 * Every refusal first asserts its scenario EXISTS (the injected role lookup really answers a member role for this
 * user in this company) and has an accepted control.
 */
import { bindHandler, SALESNAV_BIND_ROLE_REFUSED_BODY, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAbindRole000001';
const URN = `urn:li:fsd_profile:${M1}`;
const NOW = new Date('2026-12-08T12:00:00Z');

function call(body: unknown) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method: 'POST', query: {}, body } as any, res };
}

function env(over: Partial<SalesNavExtensionDeps> = {}) {
  const db = fakeDb();
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    legalCleared: () => true,
    heartbeat: async () => undefined,
    store: { table: db.table, now: () => NOW },
    now: () => NOW,
    ...over,
  };
  return { db, deps };
}

const roles = (map: Record<string, string | null>) =>
  jest.fn(async (userId: string, orgId: string) => map[`${userId}@${orgId}`] ?? null);

describe('POST /bind: Company Admin (or a live invitation) only', () => {
  it('an ordinary member -> 403 with the fixed body, NOTHING bound', async () => {
    const companyRole = roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' });
    // the scenario EXISTS: this user really is an ordinary member of this company
    expect(await companyRole(USER, ORG)).toBe('CONTENT_CREATOR');
    companyRole.mockClear();
    const e = env({ companyRole });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'BIND_NOT_PERMITTED', reason: 'company_admin_or_invitation_required' });
    expect(res._json).toEqual({ ...SALESNAV_BIND_ROLE_REFUSED_BODY });
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
    // the role was resolved for the SESSION's user in the SESSION's company (never a body field)
    expect(companyRole).toHaveBeenCalledWith(USER, ORG);
  });

  it('a role in the request body is ignored (a member claiming COMPANY_ADMIN is still refused)', async () => {
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }) });
    const { req, res } = call({ memberId: URN, role: 'COMPANY_ADMIN' });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('CONTROL: a Company Admin of the session company -> 200, bound to the session user', async () => {
    const companyRole = roles({ [`${USER}@${ORG}`]: 'COMPANY_ADMIN' });
    const e = env({ companyRole });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ bound: true });
    expect(e.db.t.salesnav_member_bindings).toHaveLength(1);
    expect(e.db.t.salesnav_member_bindings[0]).toMatchObject({ organization_id: ORG, user_id: USER });
  });

  it('a Company Admin of ANOTHER company is not an admin here -> 403, nothing bound', async () => {
    const companyRole = roles({ [`${USER}@org-b`]: 'COMPANY_ADMIN', [`${USER}@${ORG}`]: 'CONTENT_CREATOR' });
    expect(await companyRole(USER, 'org-b')).toBe('COMPANY_ADMIN');
    const e = env({ companyRole });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('an ordinary member WITH a live invitation (hasAccountInvitation -> true) -> 200 bound', async () => {
    const companyRole = roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' });
    expect(await companyRole(USER, ORG)).toBe('CONTENT_CREATOR');
    const hasAccountInvitation = jest.fn(async () => true);
    const e = env({ companyRole, hasAccountInvitation });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(200);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(1);
    // the invitation is asked for THIS user in THIS company (the session context)
    expect(hasAccountInvitation).toHaveBeenCalledWith({ organizationId: ORG, initiatedBy: USER });
  });

  it('the invitation seam DEFAULTS to false (B2 not built): a member without an injected seam is refused', async () => {
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }) });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('the role lookup THROWS -> 403 fixed body (fail closed), nothing bound; a throwing invitation seam too', async () => {
    const throwing = jest.fn(async () => { throw new Error('role store down'); });
    const e = env({ companyRole: throwing });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(throwing).toHaveBeenCalled();
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ ...SALESNAV_BIND_ROLE_REFUSED_BODY });
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);

    const e2 = env({ companyRole: roles({}), hasAccountInvitation: async () => { throw new Error('invites down'); } });
    const c2 = call({ memberId: URN });
    await bindHandler(c2.req, c2.res, e2.deps);
    expect(c2.res._status).toBe(403);
    expect(e2.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('an unreadable role (null) is not an admin -> 403', async () => {
    const e = env({ companyRole: async () => null });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('CONTROL: the legal stop still answers FIRST when not cleared - the role is never read', async () => {
    const companyRole = jest.fn(async () => 'COMPANY_ADMIN');
    const e = env({ companyRole, legalCleared: () => false });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });
    expect(companyRole).not.toHaveBeenCalled();
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);
  });

  it('the role gate runs BEFORE any binding read or write (the binding port is never touched on a refusal)', async () => {
    const bind = jest.fn();
    const memberFor = jest.fn();
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), binding: { bind, memberFor } as never });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(403);
    expect(bind).not.toHaveBeenCalled();
    expect(memberFor).not.toHaveBeenCalled();
  });
});
