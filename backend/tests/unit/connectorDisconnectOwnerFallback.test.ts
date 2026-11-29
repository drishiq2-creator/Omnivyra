/**
 * EXT01 E1 follow-up (Agent G LOW residual on 82c217e8d): DELETE /api/community-ai/connectors/[platform]
 * when the connector metadata row is missing.
 *
 * The connect callbacks now write community_ai_platform_tokens LAST (after a confirmed social_accounts
 * write). If that saveToken throws, social_accounts credentials exist with no connected_by_user_id, and
 * getConnectorConnectedByUserId returns null. Before this change:
 *   - the connecting (non-admin) user was not "owner" -> 403;
 *   - an admin's disconnect used `connectedBy ?? access.userId` -> the ADMIN's rows, missing the connector's.
 * So the credentials could not be removed through this route.
 *
 * NOW (only when connectedBy is null): owners are derived from the active social_accounts rows; a non-admin
 * owner targets only their own rows; an admin targets the single owner or gets 409 when ambiguous (nothing
 * wiped); a lookup failure is 500. connectedBy present = unchanged. Every refusal has a passing control.
 */
import type { NextApiRequest, NextApiResponse } from 'next';

type Filter = [string, string, unknown];
type Row = { id: string; user_id: string; platform: string; company_id: string; is_active: boolean };

let socialStore: Row[] = [];
/** When set, the owner lookup (select user_id) returns this instead of rows. */
let ownerLookupResult: { data: unknown; error: unknown } | null = null;
const selects: Array<{ columns: string; filters: Filter[] }> = [];

function fakeFrom(table: string) {
  const q = { columns: '', filters: [] as Filter[] };
  const run = () => {
    if (table !== 'social_accounts') return { data: null, error: null };
    if (q.columns === 'user_id' && ownerLookupResult) return ownerLookupResult;
    const rows = socialStore.filter((r) => q.filters.every(([k, c, v]) =>
      k === 'eq' ? (r as any)[c] === v : k === 'in' ? (v as unknown[]).includes((r as any)[c]) : true));
    return { data: rows.map((r) => ({ ...r })), error: null };
  };
  const chain: any = {
    select: (cols: string) => { q.columns = cols; selects.push(q); return chain; },
    eq: (c: string, v: unknown) => { q.filters.push(['eq', c, v]); return chain; },
    in: (c: string, v: unknown) => { q.filters.push(['in', c, v]); return chain; },
    then: (ok: any, ko: any) => Promise.resolve(run()).then(ok, ko),
  };
  return chain;
}

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => fakeFrom(t) } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

let mockAccess: { userId: string; role: string } = { userId: 'admin-1', role: 'COMPANY_ADMIN' };
jest.mock('../../../pages/api/community-ai/connectors/utils', () => ({
  requireManageConnectors: jest.fn(async () => mockAccess),
}));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async ({ companyId }: any) => ({ userId: 'x', companyId })),
}));

let mockConnectedBy: string | null = null;
/** The REAL connector metadata (community_ai_platform_tokens.connected_by_user_id) per platform. */
let metadataStore: Record<string, string> = {};
const mockRevokeMetadata = jest.fn(async (..._a: unknown[]) => {
  const platform = String(_a[2]);
  delete metadataStore[platform];
  return null;
});
jest.mock('../../services/platformTokenService', () => ({
  revokeToken: (...a: unknown[]) => mockRevokeMetadata(...a),
  getConnectorConnectedByUserId: jest.fn(async () => mockConnectedBy),
}));

const mockDisconnect = jest.fn(async (rows: Row[], _ctx: unknown) =>
  rows.map((r) => ({ platform: r.platform, credentials_deleted: true, revocation: { status: 'revoked' } })));
jest.mock('../../services/tenantCredentialDisconnect', () => ({
  disconnectSocialAccounts: (rows: Row[], ctx: unknown) => mockDisconnect(rows, ctx),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const route = require('../../../pages/api/community-ai/connectors/[platform]').default;

const ORG = 'co-A';
const row = (id: string, user_id: string, platform = 'linkedin'): Row => ({ id, user_id, platform, company_id: ORG, is_active: true });

async function del(platform = 'linkedin') {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await route({ method: 'DELETE', query: { platform, tenant_id: ORG, organization_id: ORG }, headers: {} } as unknown as NextApiRequest, res as NextApiResponse);
  return res as { statusCode: number; body: any };
}
const wipedIds = () => mockDisconnect.mock.calls.flatMap((c) => (c[0] as Row[]).map((r) => r.id));
const wipeRead = () => selects.find((s) => s.columns.includes('id, platform'));

beforeEach(() => {
  socialStore = [];
  ownerLookupResult = null;
  selects.length = 0;
  mockConnectedBy = null;
  metadataStore = {};
  mockAccess = { userId: 'admin-1', role: 'COMPANY_ADMIN' };
  mockRevokeMetadata.mockClear();
  mockDisconnect.mockClear();
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

describe('metadata missing: non-admin connecting user', () => {
  it('CRITICAL: the user who owns the active rows may disconnect, and only their rows are wiped', async () => {
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-m', 'member-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds()).toEqual(['sa-m']);
    expect(wipeRead()?.filters).toContainEqual(['eq', 'user_id', 'member-1']);
    // Fallback path: connector metadata was never read, so it is never deleted (Agent G, 5447aa188).
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });

  it('CRITICAL: a non-owner non-admin still gets 403 and nothing is wiped', async () => {
    mockAccess = { userId: 'member-2', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-m', 'member-1')]; // the scenario exists: someone else's credentials are there
    const r = await del();
    expect(r.statusCode).toBe(403);
    expect(mockDisconnect).not.toHaveBeenCalled();
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });

  it('CONTROL: a non-admin owning rows on ANOTHER platform is not an owner here (403)', async () => {
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-r', 'member-1', 'reddit')];
    const r = await del('linkedin');
    expect(r.statusCode).toBe(403);
    expect(mockDisconnect).not.toHaveBeenCalled();
  });
});

describe('metadata missing: admin caller', () => {
  it("CRITICAL: a single owner -> the OWNER's rows are wiped (not the admin's)", async () => {
    socialStore = [row('sa-o', 'owner-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipeRead()?.filters).toContainEqual(['eq', 'user_id', 'owner-1']);
    expect(wipedIds()).toEqual(['sa-o']);
  });

  it('CRITICAL: more than one owner -> 409 CONNECTOR_OWNER_AMBIGUOUS, nothing wiped, metadata untouched', async () => {
    socialStore = [row('sa-1', 'owner-1'), row('sa-2', 'owner-2')];
    const r = await del();
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ code: 'CONNECTOR_OWNER_AMBIGUOUS', credentials_deleted: false });
    expect(mockDisconnect).not.toHaveBeenCalled();
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });

  it('CONTROL: two rows of the SAME owner are one owner (not ambiguous)', async () => {
    socialStore = [row('sa-1', 'owner-1'), row('sa-2', 'owner-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds().sort()).toEqual(['sa-1', 'sa-2']);
  });

  it('CONTROL: no rows at all keeps the previous behaviour (targets the admin, nothing to wipe, 200)', async () => {
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipeRead()?.filters).toContainEqual(['eq', 'user_id', 'admin-1']);
    expect(wipedIds()).toEqual([]);
  });
});

// Agent G blocking finding on 5447aa188: getConnectorConnectedByUserId returns null on a read ERROR
// too, so the fallback can run while a real metadata row exists for another user (U1). Deleting
// metadata on the fallback path would strip U1's record and authority while U1's tokens stay live.
describe('fallback path never deletes connector metadata', () => {
  it('CRITICAL: non-admin row owner -> own rows wiped, revokeToken NOT called', async () => {
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-m', 'member-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds()).toEqual(['sa-m']);
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ success: true, credentials_deleted: true, metadata_deleted: false });
  });

  it('CRITICAL: admin with a single owner -> owner rows wiped, revokeToken NOT called', async () => {
    socialStore = [row('sa-o', 'owner-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds()).toEqual(['sa-o']);
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ success: true, credentials_deleted: true, metadata_deleted: false });
  });

  it("CRITICAL: read-error-shaped null with a different real connector (U1) -> U1's metadata untouched, only the caller's rows wiped", async () => {
    metadataStore = { linkedin: 'U1' };       // the real connector row exists...
    mockConnectedBy = null;                   // ...but its read failed and came back as null
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-u1', 'U1'), row('sa-m', 'member-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds()).toEqual(['sa-m']);     // U1's credentials were not touched...
    expect(metadataStore).toEqual({ linkedin: 'U1' }); // ...and neither is U1's record / authority
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });

  it('CONTROL: connectedBy present -> revokeToken IS called, after the proven wipe', async () => {
    metadataStore = { linkedin: 'owner-1' };
    mockConnectedBy = 'owner-1';
    socialStore = [row('sa-o', 'owner-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(mockRevokeMetadata).toHaveBeenCalledWith(ORG, ORG, 'linkedin');
    expect(mockRevokeMetadata.mock.invocationCallOrder[0]).toBeGreaterThan(mockDisconnect.mock.invocationCallOrder[0]);
    expect(metadataStore).toEqual({});
    expect(r.body).toMatchObject({ success: true, credentials_deleted: true, metadata_deleted: true });
  });
});

describe('owner lookup failure is 500, never "no owners"', () => {
  it.each([
    ['a returned PostgREST error', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }],
    ['a transport failure ({code:""}, status 0)', { data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 }],
    ['a blank response (data:null, error:null)', { data: null, error: null }],
  ])('CRITICAL: %s -> 500 CONNECTOR_OWNER_LOOKUP_FAILED, nothing wiped', async (_n, result) => {
    socialStore = [row('sa-o', 'owner-1')];
    ownerLookupResult = result as any;
    const r = await del();
    expect(r.statusCode).toBe(500);
    expect(r.body).toMatchObject({ code: 'CONNECTOR_OWNER_LOOKUP_FAILED' });
    expect(mockDisconnect).not.toHaveBeenCalled();
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });

  it('CONTROL: the same setup with a successful lookup disconnects (200)', async () => {
    socialStore = [row('sa-o', 'owner-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
  });
});

describe('metadata present: behaviour unchanged', () => {
  it('CONTROL: admin -> the recorded owner is targeted; no owner lookup is made', async () => {
    mockConnectedBy = 'owner-1';
    socialStore = [row('sa-o', 'owner-1'), row('sa-x', 'owner-2')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(selects.some((s) => s.columns === 'user_id')).toBe(false);
    expect(wipedIds()).toEqual(['sa-o']);
  });

  it('CONTROL: the recorded owner (non-admin) may disconnect', async () => {
    mockConnectedBy = 'member-1';
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-m', 'member-1')];
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(wipedIds()).toEqual(['sa-m']);
  });

  it('CONTROL: a non-admin who is NOT the recorded owner gets 403 even if they own rows (no fallback)', async () => {
    mockConnectedBy = 'owner-1';
    mockAccess = { userId: 'member-1', role: 'COMPANY_MEMBER' };
    socialStore = [row('sa-m', 'member-1')];
    const r = await del();
    expect(r.statusCode).toBe(403);
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it('CONTROL: an unproven wipe still answers 500 CREDENTIALS_NOT_DELETED and keeps the metadata', async () => {
    mockConnectedBy = 'owner-1';
    socialStore = [row('sa-o', 'owner-1')];
    mockDisconnect.mockImplementationOnce(async (rows: Row[]) =>
      rows.map((r) => ({ platform: r.platform, credentials_deleted: false, credentials_reason: 'x', revocation: { status: 'failed' } })) as any);
    const r = await del();
    expect(r.statusCode).toBe(500);
    expect(r.body).toMatchObject({ code: 'CREDENTIALS_NOT_DELETED' });
    expect(mockRevokeMetadata).not.toHaveBeenCalled();
  });
});
