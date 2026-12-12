/**
 * SN switch-on P2-B3 (CT decision E, 2026-12-11; plan approved 2026-12-12): the SN agreement gates who can ADD a Sales
 * Navigator account, with THE SAME decision as the route gate's steps 3-4 (gate.ts salesNavAgreementDecision):
 *   (a) a Company Admin CREATING an invitation      - not accepted -> 409 AGREEMENT_REQUIRED (the admin can accept it)
 *   (b) a Company Admin's OWN /bind                 - not accepted -> 409 AGREEMENT_REQUIRED
 *   (c) an invited MEMBER's /bind (the redeem)      - not accepted -> 403 BIND_AGREEMENT_REQUIRED ("ask your Company Admin")
 *   draft / placeholder / Omnivyra-owned refusal -> 409 AGREEMENT_UNAVAILABLE (never "accept"); an UNREADABLE decision ->
 *   503 AGREEMENT_UNREADABLE (never "accept", never a write). Each check runs BEFORE the write / RPC; an accepted agreement
 *   is the control. The idempotent already-bound answer (B3 G F1(b)) writes nothing and is unchanged.
 */
import { bindHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { accountAccessInvitationsHandler, type AccountAccessDeps } from '../../apiHandlers/salesNav/accountAccessAdmin';
import { salesNavAgreementDecision } from '../../services/salesNav/gate';
import { approvedCatalogue, ledgerAccepting, ORG as TPIG_ORG } from '../helpers/tpigGateHarness';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN = '00000000-0000-4000-8000-00000000bbbb';
const MEMBER = '00000000-0000-4000-8000-00000000dddd';
const INVITEE = '00000000-0000-4000-8000-00000000eeee';
const M1 = 'ACoAAAagreeBind00001';
const URN = `urn:li:fsd_profile:${M1}`;
const INV = '00000000-0000-4000-8000-00000000e0b3';
const NOW = new Date('2026-12-12T12:00:00Z');

const ACCEPTED = { allowed: true, reason: 'cleared' };
const NOT_ACCEPTED = { allowed: false, reason: 'tpig_agreement:required' };
const SUPERSEDED = { allowed: false, reason: 'tpig_agreement:superseded' };
const DRAFT = { allowed: false, reason: 'notice_not_final' };
const OMNIVYRA = { allowed: false, reason: 'tpig_agreement:provider_unresolved' };
const UNREADABLE = { allowed: false, reason: 'tpig_agreement:unreadable' };

describe('salesNavAgreementDecision IS the route gate\'s steps 3-4 (one decision for every caller)', () => {
  it('the repository catalogue (a draft SN agreement) -> notice_not_final', async () => {
    expect(await salesNavAgreementDecision(TPIG_ORG)).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it('an approved agreement, not accepted -> tpig_agreement:required; accepted -> cleared', async () => {
    const cat = approvedCatalogue();
    expect(await salesNavAgreementDecision(TPIG_ORG, { catalogue: cat, read: ledgerAccepting(cat, []) }))
      .toEqual({ allowed: false, reason: 'tpig_agreement:required' });
    expect(await salesNavAgreementDecision(TPIG_ORG, { catalogue: cat, read: ledgerAccepting(cat, ['salesnav:linkedin_sales_navigator']) }))
      .toEqual({ allowed: true, reason: 'cleared' });
  });
});

// -- (a) invitation create ----------------------------------------------------------------------------------------
function inviteCall(agreement: unknown) {
  const rpc = jest.fn(async () => ({ data: { code: 'created', invitation_id: INV }, error: null, status: 200 }));
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const deps: AccountAccessDeps = {
    requireTenant: (async (_q: unknown, _r: unknown, cid: string) => ({ userId: ADMIN, organizationId: cid, role: 'COMPANY_ADMIN', bypass: false })) as never,
    rpc: rpc as never, rateLimit: async () => true, audit: (async () => undefined) as never, now: () => NOW.getTime(),
    table: fakeDb().table as never,
    agreement: agreement as never,
  };
  const req = { method: 'POST', query: { companyId: ORG }, body: { inviteeUserId: INVITEE, transport: 'extension' }, headers: {} };
  return { rpc, res, run: () => accountAccessInvitationsHandler(req as never, res, deps) };
}

describe('(a) a Company Admin creating an invitation needs the company\'s accepted SN agreement', () => {
  it.each([
    ['not accepted', NOT_ACCEPTED, 409, 'AGREEMENT_REQUIRED'],
    ['a superseded acceptance', SUPERSEDED, 409, 'AGREEMENT_REQUIRED'],
    ['a draft agreement', DRAFT, 409, 'AGREEMENT_UNAVAILABLE'],
    ['an Omnivyra-owned refusal', OMNIVYRA, 409, 'AGREEMENT_UNAVAILABLE'],
    ['an UNREADABLE decision', UNREADABLE, 503, 'AGREEMENT_UNREADABLE'],
  ])('%s (%j) -> %i %s; the create RPC is never called', async (_l, d, status, error) => {
    const c = inviteCall(jest.fn(async () => d));
    await c.run();
    expect([c.res.statusCode, c.res.body]).toEqual([status, { error }]);
    expect(c.rpc).not.toHaveBeenCalled();
  });
  it('a decision that THROWS -> 503 AGREEMENT_UNREADABLE (never a write)', async () => {
    const c = inviteCall(jest.fn(async () => { throw new Error('down'); }));
    await c.run();
    expect([c.res.statusCode, c.res.body]).toEqual([503, { error: 'AGREEMENT_UNREADABLE' }]);
    expect(c.rpc).not.toHaveBeenCalled();
  });
  it('CONTROL: accepted -> the invitation is created (the RPC runs); the decision is asked for THIS company', async () => {
    const agreement = jest.fn(async () => ACCEPTED);
    const c = inviteCall(agreement);
    await c.run();
    expect(agreement).toHaveBeenCalledWith(ORG);
    expect(c.rpc).toHaveBeenCalledWith('create_salesnav_account_invitation', expect.objectContaining({ p_organization_id: ORG, p_invitee_user_id: INVITEE }));
    expect(c.res.statusCode).toBeLessThan(300);
  });
});

// -- (b) / (c) /bind -----------------------------------------------------------------------------------------------
function bindCall(role: string, agreement: unknown, over: Partial<SalesNavExtensionDeps> = {}) {
  const db = fakeDb();
  const bind = jest.fn(async () => ({ bound: true }));
  const rpc = jest.fn(async () => ({ data: { result: 'redeemed' }, error: null, status: 200 }));
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: role === 'COMPANY_ADMIN' ? ADMIN : MEMBER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    legalCleared: () => true, heartbeat: async () => undefined,
    store: { table: db.table, now: () => NOW }, now: () => NOW,
    companyRole: async () => role,
    accountInvitation: async () => (role === 'COMPANY_ADMIN' ? null : INV),
    binding: { path: 'salesnav_member_bindings', bind, memberFor: async () => null } as never,
    rpc: rpc as never,
    agreement: agreement as never,
    ...over,
  };
  const res: any = { _status: 0, _json: undefined as any, _headers: {} };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  const req = { method: 'POST', query: {}, body: { memberId: URN } } as never;
  return { bind, rpc, res, run: () => bindHandler(req, res, deps) };
}

describe('(b) a Company Admin\'s own /bind needs the accepted SN agreement', () => {
  it.each([
    ['not accepted', NOT_ACCEPTED, 409, 'AGREEMENT_REQUIRED'],
    ['a draft agreement', DRAFT, 409, 'AGREEMENT_UNAVAILABLE'],
    ['an UNREADABLE decision', UNREADABLE, 503, 'AGREEMENT_UNREADABLE'],
  ])('%s (%j) -> %i %s; nothing is bound', async (_l, d, status, error) => {
    const c = bindCall('COMPANY_ADMIN', jest.fn(async () => d));
    await c.run();
    expect([c.res._status, c.res._json]).toEqual([status, { error }]);
    expect(c.bind).not.toHaveBeenCalled();
  });
  it('CONTROL: accepted -> bound (the ordinary bind path)', async () => {
    const c = bindCall('COMPANY_ADMIN', jest.fn(async () => ACCEPTED));
    await c.run();
    expect(c.res._status).toBe(200);
    expect(c.bind).toHaveBeenCalledTimes(1);
  });
});

describe('(c) an invited MEMBER\'s /bind (the redeem) is refused until the company accepted', () => {
  it.each([
    ['not accepted', NOT_ACCEPTED, 403, 'BIND_AGREEMENT_REQUIRED'],
    ['a superseded acceptance', SUPERSEDED, 403, 'BIND_AGREEMENT_REQUIRED'],
    ['a draft agreement', DRAFT, 409, 'AGREEMENT_UNAVAILABLE'],
    ['an UNREADABLE decision', UNREADABLE, 503, 'AGREEMENT_UNREADABLE'],
  ])('%s (%j) -> %i %s; the invitation is NOT redeemed', async (_l, d, status, error) => {
    const c = bindCall('CONTENT_CREATOR', jest.fn(async () => d));
    await c.run();
    expect([c.res._status, c.res._json]).toEqual([status, { error }]);
    expect(c.rpc).not.toHaveBeenCalled();
    expect(c.bind).not.toHaveBeenCalled();
  });
  it('CONTROL: accepted -> the invitation is redeemed (the 080 RPC runs)', async () => {
    const c = bindCall('CONTENT_CREATOR', jest.fn(async () => ACCEPTED));
    await c.run();
    expect(c.rpc).toHaveBeenCalledTimes(1);
  });
  it('the idempotent already-bound answer is unchanged (writes nothing; no agreement read)', async () => {
    const agreement = jest.fn(async () => NOT_ACCEPTED);
    const db = fakeDb();
    await db.table('salesnav_member_owner').insert({ member_id: M1, organization_id: ORG });
    await db.table('salesnav_member_bindings').insert({ organization_id: ORG, user_id: MEMBER, transport: 'extension', member_id: M1 });
    const c = bindCall('CONTENT_CREATOR', agreement, { accountInvitation: async () => null, store: { table: db.table, now: () => NOW } });
    await c.run();
    expect(c.res._status).toBe(200);
    expect(agreement).not.toHaveBeenCalled();
  });
});

// -- G B-2 on P2-B3: the paths the first round left untested ----------------------------------------------------------
describe('B-2: more of the agreement path at /bind and invitation create', () => {
  it('admin /bind: a superseded acceptance -> 409 AGREEMENT_REQUIRED; nothing bound', async () => {
    const c = bindCall('COMPANY_ADMIN', jest.fn(async () => SUPERSEDED));
    await c.run();
    expect([c.res._status, c.res._json]).toEqual([409, { error: 'AGREEMENT_REQUIRED' }]);
    expect(c.bind).not.toHaveBeenCalled();
  });
  it.each([['COMPANY_ADMIN'], ['CONTENT_CREATOR']])('%s /bind: a decision that THROWS -> 503 AGREEMENT_UNREADABLE; nothing bound or redeemed', async (role) => {
    const c = bindCall(role, jest.fn(async () => { throw new Error('down'); }));
    await c.run();
    expect([c.res._status, c.res._json]).toEqual([503, { error: 'AGREEMENT_UNREADABLE' }]);
    expect(c.bind).not.toHaveBeenCalled();
    expect(c.rpc).not.toHaveBeenCalled();
  });
  it.each([['COMPANY_ADMIN'], ['CONTENT_CREATOR']])('%s /bind asks the decision for the SESSION\'s company (a.ctx.organizationId) - once', async (role) => {
    const agreement = jest.fn(async () => ACCEPTED);
    const c = bindCall(role, agreement);
    await c.run();
    expect(agreement).toHaveBeenCalledTimes(1);
    expect(agreement).toHaveBeenCalledWith(ORG);
  });
  it.each([
    ['allowed:true with a non-cleared reason', { allowed: true, reason: 'tpig_agreement:current' }],
    ['allowed:true with no reason', { allowed: true }],
    ['a non-object answer', 'yes'],
  ])('%s -> UNREADABLE everywhere: invitation 503, admin /bind 503, member /bind 503 (never a write)', async (_n, d) => {
    const inv = inviteCall(jest.fn(async () => d));
    await inv.run();
    expect([inv.res.statusCode, inv.res.body]).toEqual([503, { error: 'AGREEMENT_UNREADABLE' }]);
    expect(inv.rpc).not.toHaveBeenCalled();
    for (const role of ['COMPANY_ADMIN', 'CONTENT_CREATOR']) {
      const c = bindCall(role, jest.fn(async () => d));
      await c.run();
      expect([role, c.res._status, c.res._json]).toEqual([role, 503, { error: 'AGREEMENT_UNREADABLE' }]);
      expect(c.bind).not.toHaveBeenCalled();
      expect(c.rpc).not.toHaveBeenCalled();
    }
  });
});
