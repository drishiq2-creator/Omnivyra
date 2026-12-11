/**
 * SN B1 (owner brief 2026-12-08 §3/§6, gap analysis §2(b)): ONLY a Company Admin initiates adding a Sales Navigator
 * account. POST /api/salesnav/bind (the extension attests the member it is signed in as) therefore binds only when the
 * caller - the VERIFIED extension session's user, in the session's company - is a COMPANY_ADMIN of that company, OR
 * holds a live account invitation for themselves - which (SN B3) it then REDEEMS through the 080 RPC (see below).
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
const INV = '00000000-0000-4000-8000-00000000e0b3';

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
    // SN P2-B3 (named migration): an ACCEPTED SN agreement (refusals: snAgreementBindInvite.test.ts)
    agreement: async () => ({ allowed: true, reason: 'cleared' }),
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

  // SN B3 (replaces B1's TODO(B2) seam): an ordinary member binds ONLY by REDEEMING their own open extension invitation
  // through the 080 RPC redeem_salesnav_account_invitation (the CAS + owner claim + binding in ONE transaction). The
  // handler never writes the binding itself on this path; the member id is the extension's ATTESTED member (the signed
  // request body, canonicalised), never another source; the user and company are the SESSION's.
  it('an ordinary member WITH an open invitation -> redeemed through the RPC -> 200 bound; the binding port is NOT used', async () => {
    const companyRole = roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' });
    expect(await companyRole(USER, ORG)).toBe('CONTENT_CREATOR');
    const accountInvitation = jest.fn(async () => INV);
    const rpc = jest.fn(async () => ({ data: 'redeemed', error: null, status: 200 }));
    const bind = jest.fn();
    const e = env({ companyRole, accountInvitation, rpc, binding: { bind, memberFor: async () => null, boundInCompany: async () => false, path: 'salesnav_member_bindings' } as never });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect([res._status, res._json]).toEqual([200, { bound: true }]);
    // the invitation is asked for THIS user in THIS company (the session context)
    expect(accountInvitation).toHaveBeenCalledWith({ organizationId: ORG, initiatedBy: USER });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('redeem_salesnav_account_invitation',
      { p_invitation_id: INV, p_user_id: USER, p_organization_id: ORG, p_member_id: M1, p_transport: 'extension' });
    expect(bind).not.toHaveBeenCalled();
  });

  it('the DEFAULT invitation read: no open extension invitation for this user here -> 403, no RPC; CONTROL: an open one -> redeemed', async () => {
    const companyRole = roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' });
    const rpc = jest.fn(async () => ({ data: 'redeemed', error: null, status: 200 }));
    const e = env({ companyRole, rpc });
    // rows that must NOT count: another user, another company, the rpa transport, a redeemed and a revoked invitation
    e.db.t.salesnav_account_invitations = [
      { id: 'x1', organization_id: ORG, invitee_user_id: 'user-b', transport: 'extension', redeemed_at: null, revoked_at: null },
      { id: 'x2', organization_id: 'org-b', invitee_user_id: USER, transport: 'extension', redeemed_at: null, revoked_at: null },
      { id: 'x3', organization_id: ORG, invitee_user_id: USER, transport: 'rpa', redeemed_at: null, revoked_at: null },
      { id: 'x4', organization_id: ORG, invitee_user_id: USER, transport: 'extension', redeemed_at: '2026-12-08T00:00:00Z', revoked_at: null },
      { id: 'x5', organization_id: ORG, invitee_user_id: USER, transport: 'extension', redeemed_at: null, revoked_at: '2026-12-08T00:00:00Z' },
    ];
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect([res._status, res._json]).toEqual([403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }]);
    expect(rpc).not.toHaveBeenCalled();
    e.db.t.salesnav_account_invitations.push({ id: INV, organization_id: ORG, invitee_user_id: USER, transport: 'extension', redeemed_at: null, revoked_at: null });
    const c2 = call({ memberId: URN });
    await bindHandler(c2.req, c2.res, e.deps);
    expect(c2.res._status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('redeem_salesnav_account_invitation', expect.objectContaining({ p_invitation_id: INV }));
  });

  it('the role lookup THROWS -> 403 fixed body (fail closed), nothing bound; a throwing or unreadable invitation read too', async () => {
    const throwing = jest.fn(async () => { throw new Error('role store down'); });
    const e = env({ companyRole: throwing });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(throwing).toHaveBeenCalled();
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ ...SALESNAV_BIND_ROLE_REFUSED_BODY });
    expect(e.db.t.salesnav_member_bindings).toHaveLength(0);

    for (const accountInvitation of [async () => { throw new Error('invites down'); }, async () => 'unreadable' as const]) {
      const rpc = jest.fn();
      const e2 = env({ companyRole: roles({}), accountInvitation, rpc });
      const c2 = call({ memberId: URN });
      await bindHandler(c2.req, c2.res, e2.deps);
      expect([c2.res._status, c2.res._json]).toEqual([403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }]);
      expect(rpc).not.toHaveBeenCalled();
      expect(e2.db.t.salesnav_member_bindings).toHaveLength(0);
    }
  });

  it('redeem answers map to stable responses; an invitation-state refusal is the ONE fixed body (no invitation state leaks)', async () => {
    const cases: Array<[unknown, number, unknown]> = [
      [{ data: 'invitation_expired', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'invitation_revoked', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'invitation_redeemed', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'invitation_not_found', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'invitation_not_open', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'transport_not_invited', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'invitee_not_member', error: null, status: 200 }, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }],
      [{ data: 'member_owned_by_another_company', error: null, status: 200 }, 409, { error: 'MEMBER_OWNED_BY_ANOTHER_COMPANY' }],
      [{ data: 'account_binding_conflict', error: null, status: 200 }, 409, { error: 'ACCOUNT_BINDING_CONFLICT' }],
      [{ data: 'store_conflict', error: null, status: 200 }, 503, { error: 'STORE_UNREADABLE' }],
      [{ data: 'invalid_arguments', error: null, status: 200 }, 503, { error: 'STORE_UNREADABLE' }],
      // G F3: a code OUTSIDE the 080 contract is not a known no-write refusal - it may have committed
      [{ data: 'something_new', error: null, status: 200 }, 503, { error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' }],
      [{ data: null, error: { code: 'XX000', message: 'boom' }, status: 500 }, 503, { error: 'STORE_UNREADABLE' }],
      // LOST (the lost-response rule): it may have redeemed - never "not bound", never a refusal to retry against
      // G F1(a): a NON-2xx that claims nothing (the extension caches the member on r.ok) and carries the unknown outcome
      [undefined, 503, { error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' }],
      // G F3: an answered-but-blank answer (e.g. a blank 404 {204, null, null}) can follow a commit: unknown, not refused
      [{ data: null, error: null, status: 204 }, 503, { error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' }],
      [{ data: 42, error: null, status: 200 }, 503, { error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' }],
    ];
    for (const [answer, status, json] of cases) {
      const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => INV, rpc: async () => answer as never });
      const { req, res } = call({ memberId: URN });
      await bindHandler(req, res, e.deps);
      expect([answer, res._status, res._json]).toEqual([answer, status, json]);
    }
  });

  it('the invited path needs a canonical attested member: unresolvable -> 422 MEMBER_UNRESOLVED, no RPC', async () => {
    const rpc = jest.fn();
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => INV, rpc });
    const { req, res } = call({ memberId: 'not-a-member' });
    await bindHandler(req, res, e.deps);
    expect([res._status, res._json]).toEqual([422, { error: 'MEMBER_UNRESOLVED' }]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('C7 on the invited path: a server-login binding of this user naming ANOTHER member -> 409 conflict, no RPC (CONTROL: the same member passes)', async () => {
    const rpc = jest.fn(async () => ({ data: 'redeemed', error: null, status: 200 }));
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => INV, rpc });
    e.db.t.salesnav_member_bindings.push({ organization_id: ORG, user_id: USER, transport: 'rpa', member_id: 'ACoAAAotherMember0001' });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect([res._status, res._json]).toEqual([409, { error: 'ACCOUNT_BINDING_CONFLICT' }]);
    expect(rpc).not.toHaveBeenCalled();
    e.db.t.salesnav_member_bindings[0].member_id = M1;
    const c2 = call({ memberId: URN });
    await bindHandler(c2.req, c2.res, e.deps);
    expect(c2.res._status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  // G F1(b): a retry after a lost redeem must be safe whether or not it committed. A committed redeem leaves NO open
  // invitation, so a non-admin who is ALREADY bound (extension) to exactly the attested member gets 200 bound:true.
  it('F1(b) re-bind is idempotent: no open invitation but already bound to the SAME attested member -> 200, no RPC, nothing written', async () => {
    const rpc = jest.fn();
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => null, rpc });
    // CONTROL first: not bound -> the fixed refusal
    const c0 = call({ memberId: URN });
    await bindHandler(c0.req, c0.res, e.deps);
    expect([c0.res._status, c0.res._json]).toEqual([403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }]);
    // the scenario: the lost redeem DID commit -> the binding exists for this user, extension transport, this member
    e.db.t.salesnav_member_bindings.push({ organization_id: ORG, user_id: USER, transport: 'extension', member_id: M1 });
    const c1 = call({ memberId: URN });
    await bindHandler(c1.req, c1.res, e.deps);
    expect([c1.res._status, c1.res._json]).toEqual([200, { bound: true }]);
    expect(rpc).not.toHaveBeenCalled();
    expect(e.db.t.salesnav_member_bindings).toHaveLength(1);
  });

  it('F1(b) is narrow: bound to ANOTHER member, bound on the rpa transport only, or an unresolvable member -> the fixed refusal', async () => {
    for (const row of [
      { organization_id: ORG, user_id: USER, transport: 'extension', member_id: 'ACoAAAotherMember0001' },
      { organization_id: ORG, user_id: USER, transport: 'rpa', member_id: M1 },
      { organization_id: 'org-b', user_id: USER, transport: 'extension', member_id: M1 },
    ]) {
      const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => null });
      e.db.t.salesnav_member_bindings.push(row);
      const { req, res } = call({ memberId: URN });
      await bindHandler(req, res, e.deps);
      expect([row, res._status, res._json]).toEqual([row, 403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }]);
    }
    const e2 = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => null });
    e2.db.t.salesnav_member_bindings.push({ organization_id: ORG, user_id: USER, transport: 'extension', member_id: M1 });
    const c2 = call({ memberId: 'not-a-member' });
    await bindHandler(c2.req, c2.res, e2.deps);
    expect([c2.res._status, c2.res._json]).toEqual([403, { ...SALESNAV_BIND_ROLE_REFUSED_BODY }]);
  });

  it('F5: the redeem path refuses (503, no RPC) unless the active extension binding store IS salesnav_member_bindings', async () => {
    const rpc = jest.fn(async () => ({ data: 'redeemed', error: null, status: 200 }));
    const port = (path: string) => ({ path, bind: jest.fn(), memberFor: async () => null, boundInCompany: async () => false }) as never;
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => INV, rpc, binding: port('extension_account_bindings') });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect([res._status, res._json]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    expect(rpc).not.toHaveBeenCalled();
    // CONTROL: the same call with the salesnav_member_bindings port redeems
    const e2 = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'CONTENT_CREATOR' }), accountInvitation: async () => INV, rpc, binding: port('salesnav_member_bindings') });
    const c2 = call({ memberId: URN });
    await bindHandler(c2.req, c2.res, e2.deps);
    expect(c2.res._status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('a Company Admin binds through the ordinary path even when an invitation exists (no redeem, no invitation read)', async () => {
    const accountInvitation = jest.fn(async () => INV);
    const rpc = jest.fn();
    const e = env({ companyRole: roles({ [`${USER}@${ORG}`]: 'COMPANY_ADMIN' }), accountInvitation, rpc });
    const { req, res } = call({ memberId: URN });
    await bindHandler(req, res, e.deps);
    expect(res._status).toBe(200);
    expect(e.db.t.salesnav_member_bindings).toHaveLength(1);
    expect(accountInvitation).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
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
