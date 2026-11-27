/**
 * TPIG Phase B, WS-C - categories 3-8 + data vendors, BEHAVIOURAL through the real routes/services:
 *   3-5 CRM / CMS / webhook  -> integrationService.createIntegration / updateIntegration (via /api/integrations[/id])
 *   6   custom APIs          -> externalApis/indexMutations (tenant create), /api/external-apis/access, /company-config
 *   7   Super Admin approval -> /api/external-apis/requests/[id] (the REQUESTING company's acceptance)
 *   8   sending domains      -> /api/sending-domains POST
 *   +   data vendors         -> /api/prospect-sources/credentials PUT (next to the data-controller acknowledgement)
 * The central gate runs for real; only the session/role layer, the database and the TPIG inputs are doubled.
 */
import {
  ORG, OTHER_ORG, USER, approvedCatalogue, ledgerAccepting, mockReq, mockRes, setTpigMode,
} from '../helpers/tpigGateHarness';

// ── a recording, table-keyed fake of the database seam ──────────────────────────────────────────────────────────
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/tpigGateHarness').__db.from(t), rpc: jest.fn() } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => require('../helpers/tpigGateHarness').__db.from(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async () => true),
  resolveUserContext: jest.fn(async () => ({ defaultCompanyId: '11111111-1111-4111-8111-111111111111' })),
}));
jest.mock('../../services/rbacService', () => ({
  enforceRole: jest.fn(async () => ({ userId: '33333333-3333-4333-8333-333333333333' })),
  Role: { COMPANY_ADMIN: 'COMPANY_ADMIN', SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN' },
  getUserRole: jest.fn(async () => ({ role: 'COMPANY_ADMIN', error: null })),
  getCompanyRoleIncludingInvited: jest.fn(async () => null),
  hasPermission: jest.fn(async () => true),
  isPlatformSuperAdmin: jest.fn(async () => false),
  isSuperAdmin: jest.fn(async () => false),
}));
jest.mock('../../services/superAdminSession', () => ({ getLegacySuperAdminSession: jest.fn(() => null) }));
jest.mock('../../services/websiteService', () => ({
  resolveWebsiteForCompany: jest.fn(async () => ({ id: 'web-1' })),
  createWebsiteConnection: jest.fn(async () => ({ id: 'conn-1' })),
}));
jest.mock('../../services/integrationCredentialService', () => ({
  SECRET_CONFIG_KEYS: jest.requireActual('../../services/integrationCredentialService').SECRET_CONFIG_KEYS,
  upsertConnectionCredentials: jest.fn(async () => undefined),
  deleteConnectionCredentials: jest.fn(async () => true),
  mergeConnectionConfig: jest.fn(async (_c: string, _w: string, ns: Record<string, string>) => ns),
  splitSecretConfig: (cfg: Record<string, string>) => ({ nonSecretConfig: cfg, credentials: {} }),
}));
jest.mock('../../services/auditEventService', () => ({ recordAuditEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/cms/cmsConnectionNormalizationService', () => ({ ensureCanonicalConnectionForIntegration: jest.fn() }));
jest.mock('../../services/externalApiService', () => ({
  getAvailableApis: jest.fn(async () => [{ id: 'api-1' }, { id: 'api-2' }]),
  getCompanyDefaultApiIds: jest.fn(async () => []),
  getEnabledApis: jest.fn(async () => []),
  getEnabledApiIdsFromCompanyConfig: jest.fn(async () => ['api-1']),
  getUserApiAccess: jest.fn(async () => []),
  getPlatformConfigs: jest.fn(), getExternalApiRuntimeSnapshot: jest.fn(), savePlatformConfig: jest.fn(),
  validatePlatformConfig: jest.fn(() => ({ ok: true })),
  VALID_API_CATEGORIES: ['others'],
  saveTenantPlatformConfig: jest.fn(async () => ({ id: 'src-1' })),
}));
jest.mock('../../services/companyApiConfigCache', () => ({ invalidateCompanyConfigCache: jest.fn(), getCompanyConfigRows: jest.fn(async () => []) }));
jest.mock('../../services/companyApiConfigService', () => ({
  getAllowedPollingForCompany: jest.fn(async () => ['daily']),
  isPollingAllowedForCompany: jest.fn(async () => true),
  POLLING_OPTIONS: ['daily'],
  normalizeFilterRecord: (v: unknown) => v ?? {},
  validateFilterLimits: () => ({ ok: true }),
}));
jest.mock('../../apiHandlers/externalApis/indexShared', () => ({
  requireExternalApiAccess: jest.fn(async () => ({ userId: '33333333-3333-4333-8333-333333333333', role: 'COMPANY_ADMIN' })),
  requirePlatformAdmin: jest.fn(), parseUsageUserId: jest.fn(),
}));
jest.mock('../../security/IdentityResolver', () => ({ resolvePrincipal: jest.fn(async () => ({ ok: false })) }));
jest.mock('../../security/requireCapability', () => ({
  requireCapability: jest.fn(async () => ({ ok: true, principal: { userId: '33333333-3333-4333-8333-333333333333' } })),
}));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../services/sendingDomains/sendingDomainService', () => ({
  listSendingDomains: jest.fn(), registerSendingDomain: jest.fn(async () => ({ status: 'registered', domain: { domain: 'mail.example.test' } })),
}));
jest.mock('../../services/sendingDomains/sendingDomainRateLimit', () => ({ gateSendingDomainSesCall: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../security/TenantGuard', () => ({ requireTenantAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../services/compliance/tenantDataAck', () => {
  class TenantDataAckRequired extends Error { category = 'vendor_data'; state = 'missing'; }
  class TenantDataAckUnreadable extends Error { category = 'vendor_data'; }
  return { assertTenantDataAck: jest.fn(async () => undefined), TenantDataAckRequired, TenantDataAckUnreadable };
});
jest.mock('../../apiHandlers/prospects/leadSourceCredentials', () => ({
  configureProviderCredential: jest.fn(async () => ({ provider: 'apollo', configured: true })),
  readProviderCredentialStatus: jest.fn(), revokeProviderCredential: jest.fn(async () => ({ provider: 'apollo', revoked: true })),
}));
jest.mock('../../services/tpig/integrationAgreementLedger', () => ({
  ...jest.requireActual('../../services/tpig/integrationAgreementLedger'),
  readTpigRows: jest.fn(),
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const harness = require('../helpers/tpigGateHarness');
const ledger = require('../../services/tpig/integrationAgreementLedger');
const catalogue = require('../../services/tpig/agreementCatalogue');
const gov = require('../../services/tpig/governanceService');
const websiteService = require('../../services/websiteService');
const credService = require('../../services/integrationCredentialService');
const extApi = require('../../services/externalApiService');
const sendingDomains = require('../../services/sendingDomains/sendingDomainService');
const sesGate = require('../../services/sendingDomains/sendingDomainRateLimit');
const leadCreds = require('../../apiHandlers/prospects/leadSourceCredentials');
const dataAck = require('../../services/compliance/tenantDataAck');
const superAdminSession = require('../../services/superAdminSession');
const { LEDGER_UNREADABLE } = jest.requireActual('../../services/tpig/integrationAgreementLedger');
/* eslint-enable @typescript-eslint/no-var-requires */

const CAT = approvedCatalogue();
const db = harness.__db;
let assertSpy: jest.SpyInstance;
afterAll(() => setTpigMode(undefined));
beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  setTpigMode(undefined);
  db.reset();
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
  superAdminSession.getLegacySuperAdminSession.mockReturnValue(null);
});

const route = (p: string) => require(`../../../pages/api/${p}`).default;
async function call(handler: (q: any, r: any) => unknown, req: Record<string, unknown>) {
  const res = mockRes();
  await handler(mockReq(req), res);
  return res;
}

type EP = {
  name: string; provider: string; entryPoint?: string;
  invoke: () => Promise<any>;
  /** Proof the operation went ahead (a write / provider call happened). */
  proceeded: () => boolean;
  okStatus: number;
  setup?: () => void;
};
const EPS: EP[] = [
  {
    name: '3. CRM: POST /api/integrations (hubspot) -> createIntegration', provider: 'crm:hubspot', entryPoint: 'integration:hubspot',
    invoke: () => call(route('integrations/index'), { method: 'POST', query: { company_id: ORG }, body: { type: 'hubspot', name: 'HS', config: { access_token: 'x' } } }),
    proceeded: () => credService.upsertConnectionCredentials.mock.calls.length > 0 && db.wrote('company_integrations'),
    okStatus: 201,
  },
  {
    name: '4. CMS: POST /api/integrations (wordpress) -> createIntegration', provider: 'cms:wordpress', entryPoint: 'integration:wordpress',
    invoke: () => call(route('integrations/index'), { method: 'POST', query: { company_id: ORG }, body: { type: 'wordpress', name: 'WP', config: { site_url: 'https://blog.example.test' } } }),
    proceeded: () => websiteService.createWebsiteConnection.mock.calls.length > 0 && db.wrote('company_integrations'),
    okStatus: 201,
  },
  {
    name: '5. webhook: PUT /api/integrations/[id] (lead_webhook) -> updateIntegration', provider: 'webhook:lead_webhook', entryPoint: 'integration:lead_webhook',
    setup: () => db.set('company_integrations', { id: 'int-1', company_id: ORG, type: 'lead_webhook', config: { signing_mode: 'signed' }, website_connection_id: 'conn-1', created_by: USER }),
    invoke: () => call(route('integrations/[id]'), { method: 'PUT', query: { id: 'int-1', company_id: ORG }, body: { name: 'renamed' } }),
    proceeded: () => db.wrote('company_integrations'),
    okStatus: 200,
  },
  {
    name: '6a. custom API: tenant create (externalApis/indexMutations)', provider: 'custom_api:tenant_defined', entryPoint: 'external_api:tenant',
    invoke: async () => {
      const { handleExternalApisPost } = require('../../apiHandlers/externalApis/indexMutations');
      const res = mockRes();
      await handleExternalApisPost(mockReq({ method: 'POST', query: { companyId: ORG }, body: { name: 'My API', base_url: 'https://api.example.test' } }), res);
      return res;
    },
    proceeded: () => db.wrote('external_api_sources'),
    okStatus: 201,
  },
  {
    name: '6b. custom API: enable a source (/api/external-apis/access, is_enabled)', provider: 'custom_api:tenant_defined', entryPoint: 'external_api:enable',
    setup: () => db.set('companies', { id: ORG }),
    invoke: () => call(route('external-apis/access'), { method: 'POST', query: { companyId: ORG }, body: { api_source_id: 'api-2', is_enabled: true } }),
    proceeded: () => db.wrote('company_api_configs'),
    okStatus: 200,
  },
  {
    name: '6c. custom API: enable via the default set (/api/external-apis/access, company_default_api_ids)', provider: 'custom_api:tenant_defined', entryPoint: 'external_api:enable',
    setup: () => db.set('companies', { id: ORG }),
    invoke: () => call(route('external-apis/access'), { method: 'POST', query: { companyId: ORG }, body: { company_default_api_ids: ['api-1', 'api-2'] } }),
    proceeded: () => db.wrote('company_api_configs'),
    okStatus: 200,
  },
  {
    name: '6d. custom API: enable via /api/external-apis/company-config PUT', provider: 'custom_api:tenant_defined', entryPoint: 'external_api:enable',
    invoke: () => call(route('external-apis/company-config'), { method: 'PUT', query: { companyId: ORG, api_source_id: 'api-2' }, body: {} }),
    proceeded: () => db.wrote('company_api_configs'),
    okStatus: 200,
  },
  {
    name: '7. Super Admin approval (/api/external-apis/requests/[id] approve)', provider: 'custom_api:tenant_defined', entryPoint: 'external_api:request_approval',
    setup: () => {
      superAdminSession.getLegacySuperAdminSession.mockReturnValue({ userId: USER });
      db.set('external_api_source_requests', { id: 'req-1', company_id: ORG, status: 'sent_to_super_admin', name: 'Req', base_url: 'https://api.example.test' });
    },
    invoke: () => call(route('external-apis/requests/[id]'), { method: 'PUT', query: { id: 'req-1', companyId: ORG }, body: { action: 'approve' } }),
    proceeded: () => extApi.saveTenantPlatformConfig.mock.calls.length > 0,
    okStatus: 200,
  },
  {
    name: '8. sending domain: POST /api/sending-domains', provider: 'sending_domain:ses', entryPoint: 'sending_domain:register',
    invoke: () => call(route('sending-domains/index'), { method: 'POST', query: { companyId: ORG }, body: { domain: 'mail.example.test' } }),
    proceeded: () => sendingDomains.registerSendingDomain.mock.calls.length > 0 && sesGate.gateSendingDomainSesCall.mock.calls.length > 0,
    okStatus: 201,
  },
  {
    name: '+ data vendor: PUT /api/prospect-sources/credentials (apollo)', provider: 'data_vendor:apollo',
    invoke: () => call(route('prospect-sources/credentials'), { method: 'PUT', query: { companyId: ORG }, body: { provider: 'apollo', credentials: { api_key: 'k' } } }),
    proceeded: () => leadCreds.configureProviderCredential.mock.calls.length > 0,
    okStatus: 200,
  },
];

describe.each(EPS)('$name', (ep) => {
  const run = async () => { ep.setup?.(); return ep.invoke(); };

  it('mode unset: identical to today (proceeds) and the TPIG ledger/catalogue are never read', async () => {
    const res = await run();
    expect({ status: res.statusCode, body: res.body }).toMatchObject({ status: ep.okStatus });
    expect(ep.proceeded()).toBe(true);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    expect(assertSpy).toHaveBeenCalledTimes(1);
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, ...(ep.entryPoint ? { entryPoint: ep.entryPoint } : {}) });
  });

  it('enforce, no acceptance: 403 for exactly this provider and nothing is persisted / no provider called', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const res = await run();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'INTEGRATION_AGREEMENT_REQUIRED', provider: ep.provider, state: 'required' });
    expect(ep.proceeded()).toBe(false);
    expect(db.writes()).toEqual([]);
  });

  it('enforce, accepted: proceeds (failing control for the refusal above)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [ep.provider]));
    const res = await run();
    expect({ status: res.statusCode, body: res.body }).toMatchObject({ status: ep.okStatus });
    expect(ep.proceeded()).toBe(true);
  });

  it('enforce, ledger unreadable: 503 and nothing persisted', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
    const res = await run();
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'INTEGRATION_AGREEMENT_UNREADABLE' });
    expect(ep.proceeded()).toBe(false);
  });
});

describe('removing / narrowing access is never blocked (enforce, nothing accepted)', () => {
  beforeEach(() => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    db.set('companies', { id: ORG });
  });
  it('access.ts is_enabled:false is written', async () => {
    const res = await call(route('external-apis/access'), { method: 'POST', query: { companyId: ORG }, body: { api_source_id: 'api-1', is_enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(db.wrote('company_api_configs')).toBe(true);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('access.ts default set that only keeps an already-enabled source is written', async () => {
    const res = await call(route('external-apis/access'), { method: 'POST', query: { companyId: ORG }, body: { company_default_api_ids: ['api-1'] } });
    expect(res.statusCode).toBe(200);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('company-config enabled:false is written', async () => {
    const res = await call(route('external-apis/company-config'), { method: 'PUT', query: { companyId: ORG, api_source_id: 'api-1' }, body: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(db.wrote('company_api_configs')).toBe(true);
  });
  it('lead-source credential revoke (DELETE) still works', async () => {
    const res = await call(route('prospect-sources/credentials'), { method: 'DELETE', query: { companyId: ORG, provider: 'apollo' } });
    expect(res.statusCode).toBe(200);
    expect(leadCreds.revokeProviderCredential).toHaveBeenCalled();
  });
});

describe('approval checks the REQUESTING company, not the approver\'s context', () => {
  it('a request owned by another company is refused even though the approver context company has accepted', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all')); // accepts ORG only
    superAdminSession.getLegacySuperAdminSession.mockReturnValue({ userId: USER });
    db.set('external_api_source_requests', { id: 'req-2', company_id: OTHER_ORG, status: 'sent_to_super_admin', name: 'Req', base_url: 'https://api.example.test' });
    const res = await call(route('external-apis/requests/[id]'), { method: 'PUT', query: { id: 'req-2', companyId: ORG }, body: { action: 'approve' } });
    expect(res.statusCode).toBe(403);
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: OTHER_ORG });
    expect(extApi.saveTenantPlatformConfig).not.toHaveBeenCalled();
  });
});

describe('data vendor: the acknowledgement stays first and independent', () => {
  it('a missing data-controller acknowledgement answers as before; the TPIG ledger is not consulted', async () => {
    setTpigMode('enforce');
    dataAck.assertTenantDataAck.mockRejectedValueOnce(new dataAck.TenantDataAckRequired('x'));
    const res = await call(route('prospect-sources/credentials'), { method: 'PUT', query: { companyId: ORG }, body: { provider: 'apollo', credentials: {} } });
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'DATA_CONTROLLER_ACK_REQUIRED' });
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
});

// ─── NIT: a credential-ROTATION-only update is never gated (rotating/removing secrets always works) ───────────────
describe('updateIntegration: credential rotation is not gated; any other change is', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isCredentialRotationOnly } = require('../../services/integrationService');
  const stored = { id: 'int-9', company_id: ORG, type: 'lead_webhook', name: 'Hook', website_connection_id: 'conn-1', created_by: USER,
    config: { webhook_url: 'https://hooks.example.test/in', signing_mode: 'signed', webhook_secret: 'old-secret' } };
  const put = (body: Record<string, unknown>) => call(route('integrations/[id]'), { method: 'PUT', query: { id: 'int-9', company_id: ORG }, body });
  beforeEach(() => { db.set('company_integrations', stored); setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [])); });

  it('pure classifier (with failing controls)', () => {
    const cfg = { webhook_url: 'https://hooks.example.test/in', signing_mode: 'signed', webhook_secret: 'new-secret' };
    expect(isCredentialRotationOnly(stored, { config: cfg })).toBe(true);
    expect(isCredentialRotationOnly(stored, { config: cfg, name: 'Hook' })).toBe(true);
    expect(isCredentialRotationOnly(stored, { config: { ...cfg, webhook_url: 'https://evil.example.test/' } })).toBe(false);
    expect(isCredentialRotationOnly(stored, { config: { ...cfg, signing_mode: 'legacy' } })).toBe(false);
    expect(isCredentialRotationOnly(stored, { config: cfg, name: 'Renamed' })).toBe(false);
    expect(isCredentialRotationOnly(stored, { config: cfg, websiteId: 'web-2' })).toBe(false);
    expect(isCredentialRotationOnly(stored, { name: 'Hook' })).toBe(false);
    expect(isCredentialRotationOnly(stored, { config: { webhook_url: 'https://hooks.example.test/in', signing_mode: 'signed' } })).toBe(false);
  });
  it('enforce, nothing accepted: rotating the secret succeeds and the new secret is stored; the ledger is not consulted', async () => {
    const res = await put({ config: { webhook_url: 'https://hooks.example.test/in', signing_mode: 'signed', webhook_secret: 'new-secret' } });
    expect(res.statusCode).toBe(200);
    expect(credService.upsertConnectionCredentials).toHaveBeenCalled();
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('enforce, nothing accepted: changing the destination with the secret is refused (control)', async () => {
    const res = await put({ config: { webhook_url: 'https://other.example.test/in', signing_mode: 'signed', webhook_secret: 'new-secret' } });
    expect(res.statusCode).toBe(403);
    expect(credService.upsertConnectionCredentials).not.toHaveBeenCalled();
    expect(db.writes()).toEqual([]);
  });
});

// ─── B-1(d): direct USE senders in integrationService ───────────────────────────────────────────────────────────
describe('sendLead / publishBlog use gates', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { sendLead, publishBlog } = require('../../services/integrationService');
  it('sendLead: mode unset reads the integration as today; enforce + none sends nothing and reads no integration', async () => {
    const before = db.writes().length;
    await sendLead(ORG, { name: 'n' });
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await sendLead(ORG, { name: 'n' });
    expect(warn.mock.calls.some((c) => String(JSON.stringify(c)).includes('TPIG_AGREEMENT_REQUIRED:webhook:lead_webhook'))).toBe(true);
    expect(db.writes().length).toBe(before);
  });
  it('publishBlog: mode unset proceeds to the integration lookup; enforce + none refuses; accepted proceeds (control)', async () => {
    expect((await publishBlog(ORG, { title: 't', content: 'c' })).message).toBe('No active wordpress integration found.');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    expect((await publishBlog(ORG, { title: 't', content: 'c' })).message).toContain('TPIG_AGREEMENT_REQUIRED:cms:wordpress');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    expect((await publishBlog(ORG, { title: 't', content: 'c' })).message).toBe('No active wordpress integration found.');
  });
});

// ─── NIT (rotation): only keys STORED as credentials may change; auth_header (a header NAME) is not a secret ───────
describe('isCredentialRotationOnly uses the stored-credential key set, never the broad redaction heuristic', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isCredentialRotationOnly } = require('../../services/integrationService');
  const blog = { type: 'custom_blog_api', name: 'Blog', config: { endpoint_url: 'https://blog.example.test/api', auth_header: 'Authorization', api_key: 'old' } };
  it('changing the api_key only is a rotation; changing auth_header (with or without the key) is NOT', () => {
    expect(isCredentialRotationOnly(blog, { config: { endpoint_url: 'https://blog.example.test/api', auth_header: 'Authorization', api_key: 'new' } })).toBe(true);
    expect(isCredentialRotationOnly(blog, { config: { endpoint_url: 'https://blog.example.test/api', auth_header: 'X-Evil', api_key: 'new' } })).toBe(false);
    expect(isCredentialRotationOnly(blog, { config: { endpoint_url: 'https://blog.example.test/api', auth_header: 'X-Evil', api_key: 'old' } })).toBe(false);
  });
  it('a body whose only "secret-looking" key is auth_header is not a rotation', () => {
    expect(isCredentialRotationOnly({ ...blog, config: { auth_header: 'A' } }, { config: { auth_header: 'B' } })).toBe(false);
  });
});

// ─── N-4: validateIntegration (connection test - sends a signed test lead / calls the CMS) is gated ───────────────
describe('validateIntegration use gate', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { validateIntegration } = require('../../services/integrationService');
  beforeEach(() => db.set('company_integrations', { id: 'int-v', company_id: ORG, type: 'lead_webhook', name: 'H', website_connection_id: null,
    config: { webhook_url: 'http://plain.example.test/in', signing_mode: 'signed' } }));
  it('mode unset: the test runs as today (reaches the https check); ledger never read', async () => {
    const r = await validateIntegration('int-v', ORG);
    expect(r.code).toBe('WEBHOOK_HTTPS_REQUIRED');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('enforce, no acceptance: refused before anything is written or sent', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const r = await validateIntegration('int-v', ORG);
    expect(r).toMatchObject({ success: false, code: 'TPIG_AGREEMENT_REQUIRED' });
    expect(r.message).toContain('webhook:lead_webhook');
    expect(db.writes()).toEqual([]);
  });
  it('enforce, accepted: the test runs (control)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    expect((await validateIntegration('int-v', ORG)).code).toBe('WEBHOOK_HTTPS_REQUIRED');
  });
});
