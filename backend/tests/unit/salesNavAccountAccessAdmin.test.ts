/**
 * SN B3: the Company Admin account-access routes (invitations + usage grants) over the 080 RPCs.
 *   GET/POST /api/salesnav/admin/invitations, POST /api/salesnav/admin/invitations/revoke,
 *   GET/POST /api/salesnav/admin/grants,      POST /api/salesnav/admin/grants/revoke.
 * The 080 functions are faked faithfully for the codes the handlers map (the SQL itself is proven by the 080 replay and
 * the realschema tests). Every refusal asserts its scenario exists first (feedback: a test that passes for the wrong
 * reason). The lost-response rule: a write whose answer is lost is reported as 'unknown' (check again), never as done or
 * not done, and audited.
 */
import {
  accountAccessGrantRevokeHandler, accountAccessGrantsHandler, accountAccessInvitationRevokeHandler,
  accountAccessInvitationsHandler, INVITATION_DEFAULT_HOURS, USABLE_CHECK_LIMIT, USABLE_CONCURRENCY, type AccountAccessDeps,
} from '../../apiHandlers/salesNav/accountAccessAdmin';
import { accountKeyFor } from '../../apiHandlers/salesNav/allocationRoutes';

type Row = Record<string, any>;
const ORG = '00000000-0000-4000-8000-0000000000c1';
const ORG_B = '00000000-0000-4000-8000-0000000000c2';
const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const EMP = '00000000-0000-4000-8000-0000000000a2';
const OUTSIDER = '00000000-0000-4000-8000-0000000000a9';
const M = 'ACoAAAaccessMember0001';
const M_B = 'ACoAAAaccessMemberB001';
// walk gap 4 (CT 2026-12-12, NAMED): the routes name an account by its opaque per-company key; ids never cross them
const KM = accountKeyFor(ORG, M);
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const INV1 = '00000000-0000-4000-8000-00000000e001';
const G1 = '00000000-0000-4000-8000-00000000f001';

let db: { invitations: Row[]; grants: Row[]; owners: Row[]; members: Row[]; bindings: Row[] };
const audits: Row[] = [];
const rpcCalls: Row[] = [];
let rpcOverride: ((fn: string, args: Row) => unknown) | null;
let tableOverride: ((name: string) => unknown) | null;

const ok = (data: unknown) => Promise.resolve({ data, error: null, status: 200 });
const isAdmin = (u: unknown, org: unknown) => db.members.some((m) => m.user_id === u && m.company_id === org && m.role === 'COMPANY_ADMIN');
const isMember = (u: unknown, org: unknown) => db.members.some((m) => m.user_id === u && m.company_id === org);
let seq = 0;

function fakeRpc(fn: string, args: Row): PromiseLike<unknown> {
  rpcCalls.push({ fn, ...args });
  if (rpcOverride) { const r = rpcOverride(fn, args); if (r !== undefined) return r as PromiseLike<unknown>; }
  const open = (i: Row) => !i.redeemed_at && !i.revoked_at;
  switch (fn) {
    case 'create_salesnav_account_invitation': {
      const exp = Date.parse(String(args.p_expires_at));
      if (!args.p_organization_id || !args.p_invitee_user_id || !args.p_invited_by || !['extension', 'rpa'].includes(String(args.p_transport))) return ok({ code: 'invalid_arguments', invitation_id: null });
      if (!(exp > NOW && exp <= NOW + 168 * 3600e3)) return ok({ code: 'expiry_out_of_range', invitation_id: null });
      if (!isAdmin(args.p_invited_by, args.p_organization_id)) return ok({ code: 'inviter_not_company_admin', invitation_id: null });
      if (!isMember(args.p_invitee_user_id, args.p_organization_id)) return ok({ code: 'invitee_not_member', invitation_id: null });
      if (db.invitations.some((i) => i.organization_id === args.p_organization_id && i.invitee_user_id === args.p_invitee_user_id && i.transport === args.p_transport && open(i))) return ok({ code: 'invitation_exists', invitation_id: null });
      const id = `00000000-0000-4000-8000-0000000e${String(++seq).padStart(4, '0')}`;
      db.invitations.push({ id, organization_id: args.p_organization_id, invitee_user_id: args.p_invitee_user_id, invited_by: args.p_invited_by, transport: args.p_transport, created_at: new Date(NOW).toISOString(), expires_at: args.p_expires_at, redeemed_at: null, redeemed_member_id: null, revoked_at: null, revoke_reason: null });
      return ok({ code: 'created', invitation_id: id });
    }
    case 'revoke_salesnav_account_invitation': {
      if (!['admin_revoked', 'invitee_removed', 'superseded', 'expired'].includes(String(args.p_reason))) return Promise.resolve({ data: null, error: { code: '22023', message: 'revoke_reason_not_allowed' }, status: 400 });
      const hit = db.invitations.filter((i) => i.id === args.p_invitation_id && i.organization_id === args.p_organization_id && open(i));
      hit.forEach((i) => { i.revoked_at = new Date(NOW).toISOString(); i.revoked_by = args.p_actor; i.revoke_reason = args.p_reason; });
      return ok(hit.length);
    }
    case 'create_salesnav_usage_grant': {
      if (!args.p_organization_id || !args.p_member_id || !args.p_grantee_user_id || !args.p_granted_by) return ok('invalid_arguments');
      if (!isAdmin(args.p_granted_by, args.p_organization_id)) return ok('granter_not_company_admin');
      if (!isMember(args.p_grantee_user_id, args.p_organization_id)) return ok('grantee_not_member');
      if (!db.owners.some((o) => o.member_id === args.p_member_id && o.organization_id === args.p_organization_id)) return ok('member_not_owned');
      if (db.grants.some((g) => g.organization_id === args.p_organization_id && g.member_id === args.p_member_id && g.grantee_user_id === args.p_grantee_user_id && !g.revoked_at)) return ok('grant_exists');
      db.grants.push({ id: `00000000-0000-4000-8000-0000000f${String(++seq).padStart(4, '0')}`, organization_id: args.p_organization_id, member_id: args.p_member_id, grantee_user_id: args.p_grantee_user_id, granted_by: args.p_granted_by, granted_at: new Date(NOW).toISOString(), owner_user_id: null, owner_consented_at: null, revoked_at: null, revoke_reason: null });
      return ok('created');
    }
    case 'revoke_salesnav_usage_grants': {
      if (!args.p_organization_id || !args.p_member_id || !args.p_actor) return Promise.resolve({ data: null, error: { code: '22023', message: 'invalid_arguments' }, status: 400 });
      if (!['owner_unlinked', 'admin_revoked', 'grantee_removed', 'owner_revoked'].includes(String(args.p_reason))) return Promise.resolve({ data: null, error: { code: '22023', message: 'revoke_reason_not_allowed' }, status: 400 });
      const hit = db.grants.filter((g) => !g.revoked_at && g.organization_id === args.p_organization_id && g.member_id === args.p_member_id
        && (args.p_grant_id == null || g.id === args.p_grant_id) && (args.p_owner_user_id == null || g.owner_user_id === args.p_owner_user_id));
      hit.forEach((g) => { g.revoked_at = new Date(NOW).toISOString(); g.revoked_by = args.p_actor; g.revoke_reason = args.p_reason; });
      return ok(hit.length);
    }
    case 'salesnav_usage_grant_usable': {
      const g = db.grants.find((x) => x.organization_id === args.p_organization_id && x.member_id === args.p_member_id && x.grantee_user_id === args.p_grantee_user_id && !x.revoked_at && x.owner_user_id);
      return ok(!!g && db.bindings.some((b) => b.organization_id === args.p_organization_id && b.member_id === args.p_member_id && b.user_id === g.owner_user_id));
    }
    default: return Promise.resolve({ data: null, error: { code: 'PGRST202' }, status: 404 });
  }
}

/** A read-only PostgREST-ish builder over db.invitations / db.grants (+ companies for the audit company). */
function fakeTable(name: string) {
  if (tableOverride) { const t = tableOverride(name); if (t !== undefined) return t; }
  const src: Row[] = name === 'salesnav_account_invitations' ? db.invitations : name === 'salesnav_account_usage_grants' ? db.grants
    : name === 'salesnav_member_owner' ? db.owners : name === 'companies' ? [{ id: ORG }] : [];
  let rows = [...src];
  let cols: string[] | null = null;
  const q: any = {
    select: (c: string) => { cols = c.split(',').map((s) => s.trim()); return q; },
    eq: (k: string, v: unknown) => { rows = rows.filter((r) => r[k] === v); return q; },
    order: (k: string, o: { ascending: boolean }) => { rows.sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : 1) * (o.ascending ? 1 : -1)); return q; },
    limit: async (n: number) => ({ data: rows.slice(0, n).map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r)), error: null, status: 200 }),
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null, status: 200 }),
  };
  return q;
}

type Handler = (req: any, res: any, deps?: AccountAccessDeps) => Promise<unknown>;
async function call(h: Handler, caller: { userId: string; role: string } | null, method: string, body: unknown = {}, over: Partial<AccountAccessDeps> = {}) {
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const requireTenant = async (_q: unknown, r: any, cid: string, opts: unknown) => {
    expect(opts).toEqual({ noPlatformBypass: true });
    if (!caller) { r.status(403).json({ error: 'TENANT_ACCESS_DENIED' }); return null; }
    return { userId: caller.userId, organizationId: cid, role: caller.role, bypass: false };
  };
  await h({ method, query: { companyId: ORG }, body, headers: {} }, res, {
    requireTenant: requireTenant as never, table: fakeTable, rpc: fakeRpc, rateLimit: async () => true,
    audit: (async (e: Row) => { audits.push(e); }) as never, now: () => NOW,
    // SN P2-B3 (named migration): an ACCEPTED SN agreement (refusals: snAgreementBindInvite.test.ts)
    agreement: async () => ({ allowed: true, reason: 'cleared' }),
    ...over,
  });
  return res;
}
const A = { userId: ADMIN, role: 'COMPANY_ADMIN' };
const U = { userId: EMP, role: 'USER' };
const lost = () => Promise.resolve(undefined);
const refused = () => Promise.resolve({ data: null, error: { code: 'XX000', message: 'boom' }, status: 500 });

beforeEach(() => {
  seq = 0; audits.length = 0; rpcCalls.length = 0; rpcOverride = null; tableOverride = null;
  db = {
    invitations: [], grants: [], bindings: [],
    owners: [{ member_id: M, organization_id: ORG }, { member_id: M_B, organization_id: ORG_B }],
    members: [{ user_id: ADMIN, company_id: ORG, role: 'COMPANY_ADMIN' }, { user_id: EMP, company_id: ORG, role: 'USER' }],
  };
});

describe('every route: Company Admin of THIS company only (tenant guard without platform bypass, then the role)', () => {
  const routes: Array<[string, Handler, string, unknown]> = [
    ['GET invitations', accountAccessInvitationsHandler, 'GET', {}],
    ['POST invitations', accountAccessInvitationsHandler, 'POST', { inviteeUserId: EMP, transport: 'extension' }],
    ['POST invitations/revoke', accountAccessInvitationRevokeHandler, 'POST', { invitationId: INV1 }],
    ['GET grants', accountAccessGrantsHandler, 'GET', {}],
    ['POST grants', accountAccessGrantsHandler, 'POST', { accountKey: KM, granteeUserId: EMP }],
    ['POST grants/revoke', accountAccessGrantRevokeHandler, 'POST', { grantId: G1 }],
  ];
  it.each(routes)('%s: CONTROL an admin passes the guard; an ordinary member -> 403; a non-member -> 403; nothing called', async (_n, h, method, body) => {
    const okRes = await call(h, A, method, body);
    expect(okRes.statusCode).not.toBe(403);
    rpcCalls.length = 0;
    const user = await call(h, U, method, body);
    expect(user.statusCode).toBe(403);
    expect(user.body).toEqual({ error: 'COMPANY_ADMIN_REQUIRED' });
    const none = await call(h, null, method, body);
    expect(none.statusCode).toBe(403);
    expect(rpcCalls).toEqual([]);
  });
  it('a wrong method -> 405 with Allow', async () => {
    const r1 = await call(accountAccessInvitationsHandler, A, 'DELETE');
    expect(r1.statusCode).toBe(405);
    expect(r1.headers.Allow).toBe('GET, POST');
    const r2 = await call(accountAccessGrantRevokeHandler, A, 'GET');
    expect(r2.statusCode).toBe(405);
    expect(r2.headers.Allow).toBe('POST');
  });
  it('a rate-limited write -> 429, nothing called (CONTROL: the same call un-limited reaches the RPC)', async () => {
    await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect(rpcCalls.map((c) => c.fn)).toEqual(['create_salesnav_usage_grant']);
    rpcCalls.length = 0;
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP }, { rateLimit: async () => false });
    expect(r.statusCode).toBe(429);
    expect(rpcCalls).toEqual([]);
  });
});

describe('POST /api/salesnav/admin/invitations (create)', () => {
  it('creates an extension invitation: the actor is the SIGNED-IN admin, the expiry is server-computed (default hours), audited', async () => {
    const r = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension', invitedBy: OUTSIDER });
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ outcome: 'created', invitation_id: db.invitations[0].id });
    expect(rpcCalls).toEqual([{ fn: 'create_salesnav_account_invitation', p_organization_id: ORG, p_invitee_user_id: EMP, p_invited_by: ADMIN,
      p_transport: 'extension', p_expires_at: new Date(NOW + INVITATION_DEFAULT_HOURS * 3600e3).toISOString() }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_invitation.created', actorUserId: ADMIN,
      metadata: expect.objectContaining({ invitee_user_id: EMP, transport: 'extension', organization_id: ORG }) })]);
  });
  it('an explicit expiresInHours within 1..168 is used; outside it or not an integer -> 400, nothing called', async () => {
    const r = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'rpa', expiresInHours: 168 });
    expect(r.statusCode).toBe(200);
    expect(rpcCalls[0].p_expires_at).toBe(new Date(NOW + 168 * 3600e3).toISOString());
    for (const bad of [0, 169, 1.5, '24', -1]) {
      rpcCalls.length = 0;
      const b = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'rpa', expiresInHours: bad });
      expect([b.statusCode, b.body]).toEqual([400, { error: 'EXPIRY_INVALID' }]);
      expect(rpcCalls).toEqual([]);
    }
  });
  it('bad invitee id or transport -> 400 before any call', async () => {
    const a = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: 'nope', transport: 'extension' });
    expect([a.statusCode, a.body]).toEqual([400, { error: 'USER_ID_INVALID' }]);
    const b = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'email' });
    expect([b.statusCode, b.body]).toEqual([400, { error: 'TRANSPORT_INVALID' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('the database codes map to stable answers (each scenario asserted first)', async () => {
    // invitation_exists: an open invitation holds the slot
    await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect(db.invitations).toHaveLength(1);
    const dup = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect([dup.statusCode, dup.body]).toEqual([409, { error: 'INVITATION_EXISTS' }]);
    // invitee_not_member
    expect(isMember(OUTSIDER, ORG)).toBe(false);
    const nm = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: OUTSIDER, transport: 'extension' });
    expect([nm.statusCode, nm.body]).toEqual([404, { error: 'INVITEE_NOT_MEMBER' }]);
    // inviter_not_company_admin: the tenant role says admin but the database disagrees (demoted in between)
    db.members = db.members.filter((m) => m.user_id !== ADMIN).concat([{ user_id: ADMIN, company_id: ORG, role: 'USER' }]);
    const na = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'rpa' });
    expect([na.statusCode, na.body]).toEqual([403, { error: 'COMPANY_ADMIN_REQUIRED' }]);
    expect(db.invitations).toHaveLength(1);
  });
  it('refused -> 503 INVITATION_UNAVAILABLE (nothing claimed); LOST -> 200 outcome unknown + audited create_unknown, never "not created"', async () => {
    rpcOverride = (fn) => (fn === 'create_salesnav_account_invitation' ? refused() : undefined);
    const rf = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect([rf.statusCode, rf.body]).toEqual([503, { error: 'INVITATION_UNAVAILABLE' }]);
    expect(audits).toEqual([]);
    rpcOverride = (fn) => (fn === 'create_salesnav_account_invitation' ? lost() : undefined);
    const ls = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect([ls.statusCode, ls.body]).toEqual([200, { outcome: 'unknown' }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_invitation.create_unknown' })]);
  });
  it('an answer in the array form PostgREST may use for OUT parameters is read the same way', async () => {
    rpcOverride = (fn) => (fn === 'create_salesnav_account_invitation' ? ok([{ code: 'created', invitation_id: INV1 }]) : undefined);
    const r = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect(r.body).toEqual({ outcome: 'created', invitation_id: INV1 });
  });
  it('an answered but unrecognised shape is not a success: 503 UNEXPECTED_ANSWER', async () => {
    rpcOverride = (fn) => (fn === 'create_salesnav_account_invitation' ? ok({ code: 'created', invitation_id: null }) : undefined);
    const r = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect([r.statusCode, r.body]).toEqual([503, { error: 'UNEXPECTED_ANSWER' }]);
  });
});

describe('GET /api/salesnav/admin/invitations (list)', () => {
  it("lists THIS company's invitations with a derived state; no created_at is read (080 NB-2 pin); another company's are not shown", async () => {
    db.invitations.push(
      { id: INV1, organization_id: ORG, invitee_user_id: EMP, transport: 'extension', created_at: 'x', expires_at: new Date(NOW + 3600e3).toISOString(), redeemed_at: null, redeemed_member_id: null, revoked_at: null, revoke_reason: null },
      { id: 'i2', organization_id: ORG, invitee_user_id: EMP, transport: 'rpa', created_at: 'x', expires_at: new Date(NOW - 1).toISOString(), redeemed_at: null, redeemed_member_id: null, revoked_at: null, revoke_reason: null },
      { id: 'i3', organization_id: ORG, invitee_user_id: ADMIN, transport: 'rpa', created_at: 'x', expires_at: new Date(NOW + 1).toISOString(), redeemed_at: 'r', redeemed_member_id: M, revoked_at: null, revoke_reason: null },
      { id: 'i4', organization_id: ORG, invitee_user_id: ADMIN, transport: 'extension', created_at: 'x', expires_at: new Date(NOW + 1).toISOString(), redeemed_at: null, redeemed_member_id: null, revoked_at: 'v', revoke_reason: 'admin_revoked' },
      { id: 'iB', organization_id: ORG_B, invitee_user_id: OUTSIDER, transport: 'rpa', created_at: 'x', expires_at: new Date(NOW + 1).toISOString(), redeemed_at: null, redeemed_member_id: null, revoked_at: null, revoke_reason: null },
    );
    const r = await call(accountAccessInvitationsHandler, A, 'GET');
    expect(r.statusCode).toBe(200);
    expect(r.headers['Cache-Control']).toBe('no-store');
    const byId = Object.fromEntries(r.body.invitations.map((i: Row) => [i.id, i.state]));
    expect(byId).toEqual({ [INV1]: 'open', i2: 'expired', i3: 'redeemed', i4: 'revoked' });
    expect(r.body.invitations.every((i: Row) => !('created_at' in i))).toBe(true);
    expect(r.body.truncated).toBeUndefined();
  });
  it('a read that is not an answer -> 503 STORE_UNREADABLE, never an empty list (CONTROL: the same table answering gives 200)', async () => {
    const good = await call(accountAccessInvitationsHandler, A, 'GET');
    // walk gap 8 (CT 2026-12-12, NAMED body change): the read also carries the server's invitation lifetimes
    expect([good.statusCode, good.body]).toEqual([200, { invitations: [], limits: { defaultHours: 72, maxHours: 168 } }]);
    tableOverride = (name) => (name === 'salesnav_account_invitations'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: 'PGRST205' }, status: 404 }) }) }) }) }
      : undefined);
    const bad = await call(accountAccessInvitationsHandler, A, 'GET');
    expect([bad.statusCode, bad.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
  });
});

describe('POST /api/salesnav/admin/invitations/revoke', () => {
  beforeEach(() => {
    db.invitations.push({ id: INV1, organization_id: ORG, invitee_user_id: EMP, transport: 'extension', expires_at: new Date(NOW + 3600e3).toISOString(), redeemed_at: null, revoked_at: null });
  });
  it('revokes ONE open invitation of this company with reason admin_revoked, actor = the signed-in admin, audited', async () => {
    const r = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1, reason: 'expired', actor: OUTSIDER });
    expect([r.statusCode, r.body]).toEqual([200, { revoked: 1 }]);
    expect(rpcCalls).toEqual([{ fn: 'revoke_salesnav_account_invitation', p_organization_id: ORG, p_invitation_id: INV1, p_actor: ADMIN, p_reason: 'admin_revoked' }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_invitation.revoked', resourceId: INV1 })]);
  });
  it('0 rows (already revoked, redeemed or another company) -> 200 revoked:0, not an error, not audited', async () => {
    await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
    audits.length = 0;
    const again = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
    expect([again.statusCode, again.body]).toEqual([200, { revoked: 0 }]);
    expect(audits).toEqual([]);
  });
  it('bad id -> 400; refused -> 503; LOST -> 200 revoked unknown + audited revoke_unknown', async () => {
    const b = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: 'x' });
    expect([b.statusCode, b.body]).toEqual([400, { error: 'INVITATION_ID_INVALID' }]);
    rpcOverride = () => refused();
    const rf = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
    expect([rf.statusCode, rf.body]).toEqual([503, { error: 'REVOKE_UNAVAILABLE' }]);
    rpcOverride = () => lost();
    const ls = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
    expect([ls.statusCode, ls.body]).toEqual([200, { revoked: 'unknown' }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_invitation.revoke_unknown' })]);
  });
});

describe('POST /api/salesnav/admin/grants (create)', () => {
  it('creates a grant on an account THIS company owns; granted_by = the signed-in admin; audited', async () => {
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP, grantedBy: OUTSIDER });
    expect([r.statusCode, r.body]).toEqual([200, { outcome: 'created' }]);
    expect(rpcCalls).toEqual([{ fn: 'create_salesnav_usage_grant', p_organization_id: ORG, p_member_id: M, p_grantee_user_id: EMP, p_granted_by: ADMIN }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_usage_grant.created', metadata: expect.objectContaining({ member_id: M, grantee_user_id: EMP }) })]);
  });
  it('codes: member_not_owned (another company) -> 404, grant_exists -> 409 with the dead-end explained, grantee_not_member -> 404', async () => {
    expect(db.owners.find((o) => o.member_id === M_B)?.organization_id).toBe(ORG_B);
    const no = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: accountKeyFor(ORG, M_B), granteeUserId: EMP });
    expect([no.statusCode, no.body]).toEqual([404, { error: 'MEMBER_NOT_OWNED' }]);
    await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect(db.grants).toHaveLength(1);
    const dup = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([dup.statusCode, dup.body]).toEqual([409, { error: 'GRANT_EXISTS', hint: 'revoke_existing_grant_first' }]);
    expect(isMember(OUTSIDER, ORG)).toBe(false);
    const gm = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: OUTSIDER });
    expect([gm.statusCode, gm.body]).toEqual([404, { error: 'GRANTEE_NOT_MEMBER' }]);
  });
  it('a raw / malformed account or bad grantee -> 400 before any call', async () => {
    const a = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: 'not-a-key', granteeUserId: EMP });
    expect([a.statusCode, a.body]).toEqual([400, { error: 'ACCOUNT_KEY_REQUIRED' }]);
    const raw = await call(accountAccessGrantsHandler, A, 'POST', { memberId: M, granteeUserId: EMP });
    expect([raw.statusCode, raw.body]).toEqual([400, { error: 'ACCOUNT_KEY_REQUIRED' }]);
    const b = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: 'x' });
    expect([b.statusCode, b.body]).toEqual([400, { error: 'USER_ID_INVALID' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('refused -> 503; LOST -> 200 outcome unknown + audited create_unknown', async () => {
    rpcOverride = () => refused();
    const rf = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([rf.statusCode, rf.body]).toEqual([503, { error: 'GRANT_UNAVAILABLE' }]);
    rpcOverride = () => lost();
    const ls = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([ls.statusCode, ls.body]).toEqual([200, { outcome: 'unknown' }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_usage_grant.create_unknown' })]);
  });
});

describe('GET /api/salesnav/admin/grants (list)', () => {
  beforeEach(() => {
    db.grants.push(
      { id: G1, organization_id: ORG, member_id: M, grantee_user_id: EMP, granted_at: '2026-12-10T10:00:00Z', owner_user_id: ADMIN, owner_consented_at: '2026-12-10T10:01:00Z', revoked_at: null, revoke_reason: null },
      { id: 'g2', organization_id: ORG, member_id: M, grantee_user_id: ADMIN, granted_at: '2026-12-10T09:00:00Z', owner_user_id: null, owner_consented_at: null, revoked_at: null, revoke_reason: null },
      { id: 'g3', organization_id: ORG, member_id: M, grantee_user_id: OUTSIDER, granted_at: '2026-12-10T08:00:00Z', owner_user_id: null, owner_consented_at: null, revoked_at: 'r', revoke_reason: 'admin_revoked' },
      { id: 'gB', organization_id: ORG_B, member_id: M_B, grantee_user_id: OUTSIDER, granted_at: '2026-12-10T08:00:00Z', owner_user_id: null, owner_consented_at: null, revoked_at: null, revoke_reason: null },
    );
  });
  it('states come from the row; USABLE comes ONLY from salesnav_usage_grant_usable, called for consented unrevoked grants only', async () => {
    db.bindings.push({ organization_id: ORG, member_id: M, user_id: ADMIN });
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.statusCode).toBe(200);
    const s = Object.fromEntries(r.body.grants.map((g: Row) => [g.id, [g.state, g.usable]]));
    expect(s).toEqual({ [G1]: ['consented', true], g2: ['pending_consent', false], g3: ['revoked', false] });
    expect(rpcCalls).toEqual([{ fn: 'salesnav_usage_grant_usable', p_organization_id: ORG, p_member_id: M, p_grantee_user_id: EMP }]);
  });
  it("answers the accounts THIS company holds (073 owner rows, as key + label) for the grant form; another company's are not shown", async () => {
    db.owners.push({ member_id: 'ACoAAAaccessMember0002', organization_id: ORG });
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.body.accounts).toEqual([
      { accountKey: KM, label: 'LinkedIn account ending 0001' },
      { accountKey: accountKeyFor(ORG, 'ACoAAAaccessMember0002'), label: 'LinkedIn account ending 0002' },
    ]);
    expect(r.body.accounts_truncated).toBeUndefined();
  });
  it('the owner read not answering -> 503 STORE_UNREADABLE (never "no accounts")', async () => {
    tableOverride = (name) => (name === 'salesnav_member_owner'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: 'XX000' }, status: 500 }) }) }) }) }
      : undefined);
    const bad = await call(accountAccessGrantsHandler, A, 'GET');
    expect([bad.statusCode, bad.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
  });
  it('consented but the consenting owner no longer bound -> usable false (the RPC decides, not the columns)', async () => {
    expect(db.bindings).toEqual([]);
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.body.grants.find((g: Row) => g.id === G1)).toEqual(expect.objectContaining({ state: 'consented', usable: false }));
  });
  it('a usable() call that is not an answer -> usable null ("unknown"), never false or true', async () => {
    rpcOverride = (fn) => (fn === 'salesnav_usage_grant_usable' ? lost() : undefined);
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.body.grants.find((g: Row) => g.id === G1).usable).toBeNull();
  });
  it('the grants read not answering -> 503 STORE_UNREADABLE (CONTROL: answering gives 200)', async () => {
    const good = await call(accountAccessGrantsHandler, A, 'GET');
    expect(good.statusCode).toBe(200);
    tableOverride = (name) => (name === 'salesnav_account_usage_grants'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async () => { throw new Error('socket'); } }) }) }) }
      : undefined);
    const bad = await call(accountAccessGrantsHandler, A, 'GET');
    expect([bad.statusCode, bad.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
  });
});

describe('G Q7: the usable() checks are bounded (count AND concurrency)', () => {
  it(`at most USABLE_CHECK_LIMIT (${50}) checks, at most USABLE_CONCURRENCY in flight; beyond the limit usable is null, never guessed`, async () => {
    expect(USABLE_CHECK_LIMIT).toBe(50);
    for (let i = 0; i < USABLE_CHECK_LIMIT + 3; i += 1) {
      db.grants.push({ id: `g${String(i).padStart(3, '0')}`, organization_id: ORG, member_id: M, grantee_user_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        granted_at: `2026-12-10T10:${String(59 - (i % 60)).padStart(2, '0')}:${String(i).padStart(2, '0')}Z`, owner_user_id: ADMIN, owner_consented_at: 'c', revoked_at: null, revoke_reason: null });
    }
    let inFlight = 0; let maxInFlight = 0;
    rpcOverride = (fn) => {
      if (fn !== 'salesnav_usage_grant_usable') return undefined;
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((res) => setTimeout(() => { inFlight -= 1; res({ data: true, error: null, status: 200 }); }, 1));
    };
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.statusCode).toBe(200);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_usage_grant_usable')).toHaveLength(USABLE_CHECK_LIMIT);
    expect(maxInFlight).toBeGreaterThan(1);                      // checks overlap (bounded concurrency, not serial)
    expect(maxInFlight).toBeLessThanOrEqual(USABLE_CONCURRENCY);
    const usable = r.body.grants.map((g: Row) => g.usable);
    expect(usable.filter((u: unknown) => u === true)).toHaveLength(USABLE_CHECK_LIMIT);
    expect(usable.filter((u: unknown) => u === null)).toHaveLength(3);
    // the order of the list is the read's order (the checks do not reorder it)
    expect(r.body.grants.map((g: Row) => g.id)).toEqual([...db.grants].sort((a, b) => (a.granted_at < b.granted_at ? 1 : -1)).map((g) => g.id));
  });
});

describe('G F3: an ANSWERED but blank / unrecognised write answer may follow a commit -> unknown, never "nothing changed"', () => {
  beforeEach(() => {
    db.invitations.push({ id: INV1, organization_id: ORG, invitee_user_id: EMP, transport: 'extension', expires_at: new Date(NOW + 3600e3).toISOString(), redeemed_at: null, revoked_at: null });
    db.grants.push({ id: G1, organization_id: ORG, member_id: M, grantee_user_id: EMP, owner_user_id: null, revoked_at: null });
  });
  const blanks = [{ data: null, error: null, status: 204 }, { data: 'x', error: null, status: 200 }, { data: -1, error: null, status: 200 }];
  it('invitation revoke: blank/unrecognised -> 503 UNEXPECTED_ANSWER + audited revoke_unknown (CONTROL: a refusal stays REVOKE_UNAVAILABLE)', async () => {
    for (const b of blanks) {
      audits.length = 0;
      rpcOverride = () => Promise.resolve(b);
      const r = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
      expect([b, r.statusCode, r.body]).toEqual([b, 503, { error: 'UNEXPECTED_ANSWER' }]);
      expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_invitation.revoke_unknown' })]);
    }
    rpcOverride = () => refused();
    const rf = await call(accountAccessInvitationRevokeHandler, A, 'POST', { invitationId: INV1 });
    expect([rf.statusCode, rf.body]).toEqual([503, { error: 'REVOKE_UNAVAILABLE' }]);
  });
  it('grant revoke: blank/unrecognised -> 503 UNEXPECTED_ANSWER + audited revoke_unknown', async () => {
    for (const b of blanks) {
      audits.length = 0;
      rpcOverride = () => Promise.resolve(b);
      const r = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
      expect([b, r.statusCode, r.body]).toEqual([b, 503, { error: 'UNEXPECTED_ANSWER' }]);
      expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_usage_grant.revoke_unknown' })]);
    }
  });
  it('create invitation / create grant: a blank answer -> 503 UNEXPECTED_ANSWER + audited create_unknown', async () => {
    rpcOverride = () => Promise.resolve({ data: null, error: null, status: 204 });
    const i = await call(accountAccessInvitationsHandler, A, 'POST', { inviteeUserId: EMP, transport: 'extension' });
    expect([i.statusCode, i.body]).toEqual([503, { error: 'UNEXPECTED_ANSWER' }]);
    const g = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([g.statusCode, g.body]).toEqual([503, { error: 'UNEXPECTED_ANSWER' }]);
    expect(audits.map((a) => a.action)).toEqual(['salesnav_invitation.create_unknown', 'salesnav_usage_grant.create_unknown']);
  });
});

describe('POST /api/salesnav/admin/grants/revoke', () => {
  beforeEach(() => {
    db.grants.push({ id: G1, organization_id: ORG, member_id: M, grantee_user_id: EMP, owner_user_id: ADMIN, revoked_at: null },
      { id: 'g2', organization_id: ORG, member_id: M, grantee_user_id: ADMIN, owner_user_id: null, revoked_at: null });
  });
  it('revokes exactly the named grant (p_grant_id given, owner filter NULL), reason admin_revoked, actor = signed-in admin', async () => {
    const r = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1, reason: 'owner_unlinked' });
    expect([r.statusCode, r.body]).toEqual([200, { revoked: 1 }]);
    expect(rpcCalls).toEqual([{ fn: 'revoke_salesnav_usage_grants', p_organization_id: ORG, p_member_id: M, p_owner_user_id: null, p_grant_id: G1, p_actor: ADMIN, p_reason: 'admin_revoked' }]);
    expect(db.grants.find((g) => g.id === 'g2')?.revoked_at).toBeNull();
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_usage_grant.revoked', resourceId: G1 })]);
  });
  it('a grant id is REQUIRED (no "revoke all of the member" from this route): missing -> 400, nothing called', async () => {
    const r = await call(accountAccessGrantRevokeHandler, A, 'POST', {});
    expect([r.statusCode, r.body]).toEqual([400, { error: 'GRANT_ID_INVALID' }]);
    expect(rpcCalls).toEqual([]);
    expect(db.grants.every((g) => g.revoked_at === null)).toBe(true);
  });
  it('refused -> 503; LOST -> 200 revoked unknown + audited revoke_unknown', async () => {
    rpcOverride = () => refused();
    const rf = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
    expect([rf.statusCode, rf.body]).toEqual([503, { error: 'REVOKE_UNAVAILABLE' }]);
    rpcOverride = () => lost();
    const ls = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
    expect([ls.statusCode, ls.body]).toEqual([200, { revoked: 'unknown' }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_usage_grant.revoke_unknown' })]);
  });
});

// ---- walk gap 4 (CT 2026-12-12): THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER on the Company Admin access routes -----
describe('walk gap 4: no member id in any account-access answer; writes take the opaque key / the grant id', () => {
  beforeEach(() => {
    db.invitations.push({ id: INV1, organization_id: ORG, invitee_user_id: EMP, transport: 'extension', created_at: 'x', expires_at: new Date(NOW + 1).toISOString(), redeemed_at: 'r', redeemed_member_id: M, revoked_at: null, revoke_reason: null });
    db.grants.push({ id: G1, organization_id: ORG, member_id: M, grantee_user_id: EMP, granted_at: '2026-12-10T10:00:00Z', owner_user_id: ADMIN, owner_consented_at: '2026-12-10T10:01:00Z', revoked_at: null, revoke_reason: null });
    db.bindings.push({ organization_id: ORG, member_id: M, user_id: ADMIN });
  });
  it('GET invitations: a redeemed invitation names its account by key + label (no redeemed_member_id); the id appears nowhere', async () => {
    const r = await call(accountAccessInvitationsHandler, A, 'GET');
    expect(r.statusCode).toBe(200);
    expect(r.body.invitations).toHaveLength(1);                                                            // not vacuous
    expect(r.body.invitations[0]).not.toHaveProperty('redeemed_member_id');
    expect(r.body.invitations[0].redeemed_account).toEqual({ accountKey: KM, label: 'LinkedIn account ending 0001' });
    expect(JSON.stringify(r.body)).not.toContain(M);
  });
  it('GET grants: each grant names its account by key + label (no member_id); the id appears nowhere', async () => {
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.statusCode).toBe(200);
    expect(r.body.grants).toHaveLength(1);
    expect(r.body.grants[0]).not.toHaveProperty('member_id');
    expect(r.body.grants[0]).toMatchObject({ id: G1, accountKey: KM, label: 'LinkedIn account ending 0001', usable: true });
    expect(JSON.stringify(r.body)).not.toContain(M);
  });
  it('POST grants: the key maps back over THIS company\'s owned accounts (the RPC gets the id); an unknown key -> 404, nothing called', async () => {
    const ok = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: ADMIN });   // ADMIN: EMP already holds a grant on M in this describe (GRANT_EXISTS)
    expect([ok.statusCode, ok.body]).toEqual([200, { outcome: 'created' }]);
    expect(rpcCalls).toEqual([expect.objectContaining({ fn: 'create_salesnav_usage_grant', p_member_id: M })]);
    rpcCalls.length = 0;
    const other = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: accountKeyFor(ORG_B, M_B), granteeUserId: EMP });
    expect([other.statusCode, other.body]).toEqual([404, { error: 'MEMBER_NOT_OWNED' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('POST grants: the owned-accounts read not answering -> 503 STORE_UNREADABLE, nothing called', async () => {
    tableOverride = (name) => (name === 'salesnav_member_owner'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: 'XX000' }, status: 500 }) }) }) }) }
      : undefined);
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([r.statusCode, r.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('POST grants/revoke: the grant id alone - the account is the grant row\'s own (THIS company); a raw memberId -> 400', async () => {
    const r = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
    expect([r.statusCode, r.body]).toEqual([200, { revoked: 1 }]);
    expect(rpcCalls).toEqual([expect.objectContaining({ fn: 'revoke_salesnav_usage_grants', p_member_id: M, p_grant_id: G1 })]);
    rpcCalls.length = 0;
    const raw = await call(accountAccessGrantRevokeHandler, A, 'POST', { memberId: M, grantId: G1 });
    expect([raw.statusCode, raw.body]).toEqual([400, { error: 'ACCOUNT_KEY_REQUIRED' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('POST grants/revoke: a grant of ANOTHER company or no such grant -> 404 GRANT_NOT_FOUND; the read failing -> 503; nothing called', async () => {
    db.grants.push({ id: 'gB0', organization_id: ORG_B, member_id: M_B, grantee_user_id: OUTSIDER, owner_user_id: null, revoked_at: null });
    const GB = '00000000-0000-4000-8000-00000000f0b0';
    db.grants[db.grants.length - 1].id = GB;
    const other = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: GB });
    expect([other.statusCode, other.body]).toEqual([404, { error: 'GRANT_NOT_FOUND' }]);
    const none = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: '00000000-0000-4000-8000-00000000f999' });
    expect([none.statusCode, none.body]).toEqual([404, { error: 'GRANT_NOT_FOUND' }]);
    tableOverride = (name) => (name === 'salesnav_account_usage_grants'
      ? { select: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { code: 'XX000' }, status: 500 }) }) }) }) }
      : undefined);
    const broken = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
    expect([broken.statusCode, broken.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    expect(rpcCalls).toEqual([]);
  });
});

// ---- grant parity (CT 2026-12-12): a usage grant needs the company's accepted SN agreement, like an invitation --------
describe('grant parity: POST grants refuses before any write unless the SN agreement is accepted (the invitation codes)', () => {
  it.each([
    ['not accepted', async () => ({ allowed: false, reason: 'tpig_agreement:required' }), 409, 'AGREEMENT_REQUIRED'],
    ['superseded', async () => ({ allowed: false, reason: 'tpig_agreement:superseded' }), 409, 'AGREEMENT_REQUIRED'],
    ['a draft agreement', async () => ({ allowed: false, reason: 'notice_not_final' }), 409, 'AGREEMENT_UNAVAILABLE'],
    ['provider unresolved (Omnivyra)', async () => ({ allowed: false, reason: 'tpig_agreement:provider_unresolved' }), 409, 'AGREEMENT_UNAVAILABLE'],
    ['unreadable', async () => ({ allowed: false, reason: 'tpig_agreement:unreadable' }), 503, 'AGREEMENT_UNREADABLE'],
    ['a throw', async () => { throw new Error('down'); }, 503, 'AGREEMENT_UNREADABLE'],
  ])('%s -> refused (status and code below); no RPC, no audit, no grant', async (_n, agreement, status, code) => {
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP }, { agreement: agreement as never });
    expect([r.statusCode, r.body]).toEqual([status, { error: code }]);
    expect(rpcCalls).toEqual([]);
    expect(audits).toEqual([]);
    expect(db.grants).toHaveLength(0);
  });
  it('CONTROL: accepted -> the grant is created', async () => {
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP }, { agreement: async () => ({ allowed: true, reason: 'cleared' }) });
    expect([r.statusCode, r.body]).toEqual([200, { outcome: 'created' }]);
    expect(db.grants).toHaveLength(1);
  });
  it('revoking a grant is NOT gated on the agreement (taking access away is always allowed)', async () => {
    db.grants.push({ id: G1, organization_id: ORG, member_id: M, grantee_user_id: EMP, owner_user_id: null, revoked_at: null });
    const r = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 }, { agreement: async () => ({ allowed: false, reason: 'tpig_agreement:required' }) });
    expect([r.statusCode, r.body]).toEqual([200, { revoked: 1 }]);
  });
});

// ---- G re-check (de2a75cf5) ------------------------------------------------------------------------------------------
describe('G F6: the key is bound to THIS company - a key made for another company never reaches this company\'s own account', () => {
  it('POST grants: M is ORG\'s; accountKeyFor(ORG_B, M) against ORG -> 404 MEMBER_NOT_OWNED, no RPC (CONTROL: accountKeyFor(ORG, M) -> 200)', async () => {
    expect(db.owners.some((o) => o.member_id === M && o.organization_id === ORG)).toBe(true);           // M IS this company's
    const foreign = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: accountKeyFor(ORG_B, M), granteeUserId: EMP });
    expect([foreign.statusCode, foreign.body]).toEqual([404, { error: 'MEMBER_NOT_OWNED' }]);
    expect(rpcCalls).toEqual([]);
    expect(db.grants).toHaveLength(0);
    const own = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: accountKeyFor(ORG, M), granteeUserId: EMP });
    expect([own.statusCode, own.body]).toEqual([200, { outcome: 'created' }]);
  });
});

describe('G F8: a non-canonical STORED id (urn:li:fsd_profile:<id>) is keyed by its canonical id and reaches the database as stored', () => {
  const STORED = `urn:li:fsd_profile:${M}`;
  beforeEach(() => { db.owners = [{ member_id: STORED, organization_id: ORG }]; });
  it('GET grants accounts: the key is the canonical one (the same key POST maps)', async () => {
    const r = await call(accountAccessGrantsHandler, A, 'GET');
    expect(r.body.accounts).toEqual([{ accountKey: accountKeyFor(ORG, M), label: 'LinkedIn account ending 0001' }]);
  });
  it('POST grants by that key: the RPC gets the STORED id (the 080 owner check matches the row) -> created, never a false 404', async () => {
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: accountKeyFor(ORG, M), granteeUserId: EMP });
    expect([r.statusCode, r.body]).toEqual([200, { outcome: 'created' }]);
    expect(rpcCalls).toEqual([expect.objectContaining({ fn: 'create_salesnav_usage_grant', p_member_id: STORED })]);
  });
  it('POST grants/revoke: the grant row\'s STORED id reaches the RPC (revoked 1, never a false "nothing to revoke" / 404)', async () => {
    db.grants.push({ id: G1, organization_id: ORG, member_id: STORED, grantee_user_id: EMP, owner_user_id: null, revoked_at: null });
    const r = await call(accountAccessGrantRevokeHandler, A, 'POST', { grantId: G1 });
    expect([r.statusCode, r.body]).toEqual([200, { revoked: 1 }]);
    expect(rpcCalls).toEqual([expect.objectContaining({ fn: 'revoke_salesnav_usage_grants', p_member_id: STORED })]);
  });
});

describe('G F9: a TRUNCATED owned-accounts read is unreadable (503), never "not owned" (404)', () => {
  it('more rows than the lookup limit -> 503 STORE_UNREADABLE, no RPC', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OWNED_LOOKUP_LIMIT } = require('../../apiHandlers/salesNav/accountAccessAdmin');
    const many = Array.from({ length: OWNED_LOOKUP_LIMIT + 1 }, (_x, i) => ({ member_id: `ACoAAAbulk${String(i).padStart(10, '0')}` }));
    tableOverride = (name) => (name === 'salesnav_member_owner'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async (n: number) => ({ data: many.slice(0, n), error: null, status: 200 }) }) }) }) }
      : undefined);
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([r.statusCode, r.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    expect(rpcCalls).toEqual([]);
  });
  it('BOUNDARY: exactly OWNED_LOOKUP_LIMIT rows is a complete list -> the key maps (200), never 503', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OWNED_LOOKUP_LIMIT } = require('../../apiHandlers/salesNav/accountAccessAdmin');
    const rows = [{ member_id: M }, ...Array.from({ length: OWNED_LOOKUP_LIMIT - 1 }, (_x, i) => ({ member_id: `ACoAAAbulk${String(i).padStart(10, '0')}` }))];
    expect(rows).toHaveLength(OWNED_LOOKUP_LIMIT);
    tableOverride = (name) => (name === 'salesnav_member_owner'
      ? { select: () => ({ eq: () => ({ order: () => ({ limit: async (n: number) => ({ data: rows.slice(0, n), error: null, status: 200 }) }) }) }) }
      : undefined);
    const r = await call(accountAccessGrantsHandler, A, 'POST', { accountKey: KM, granteeUserId: EMP });
    expect([r.statusCode, r.body]).toEqual([200, { outcome: 'created' }]);
  });
});
