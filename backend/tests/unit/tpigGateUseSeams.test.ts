/**
 * TPIG Phase B, WS-C review follow-up B-1(d): USE gates on non-social integrations and on the remaining social /
 * community use seams, BEHAVIOURAL through the real services (the central gate runs for real; only the database,
 * providers and TPIG inputs are doubled).
 *
 *   lead webhook delivery     -> outboundCrmSyncService.syncToCrm (webhook_only)
 *   CMS publishing            -> publishingJobService.executeClaimedPublishingJob
 *   CMS reads                 -> cmsReconciliationService.buildCmsReconciliationReport
 *   custom API execution      -> externalApi/execution.executeWithAccountLoop (company-owned sources)
 *   data-vendor key use       -> enrichment/providers/credentials.resolveCredential
 *   community connector use   -> platformTokenService.getToken (executor, scheduler, Reddit listening)
 *   provider reconciliation   -> providerReconciliation/reconcileRow
 *
 * Each: mode unset -> proceeds and the TPIG ledger/catalogue are never read; enforce + no acceptance -> no provider
 * call, the skip/refusal recorded, nothing deleted; enforce + accepted -> proceeds (failing control).
 */
import { ORG, approvedCatalogue, ledgerAccepting, setTpigMode } from '../helpers/tpigGateHarness';

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/tpigGateHarness').__db.from(t), rpc: jest.fn() } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => require('../helpers/tpigGateHarness').__db.from(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../services/audit/complianceAuditService', () => ({ recordComplianceAudit: jest.fn(async () => undefined) }));
jest.mock('../../services/integrationService', () => ({ getIntegrations: jest.fn(async () => []), getIntegration: jest.fn(async () => ({ config: {} })) }));
jest.mock('../../../lib/security/safeFetch', () => ({ safeFetch: jest.fn(async () => { throw new Error('provider contacted'); }) }));
jest.mock('../../services/cms/registry', () => {
  const adapter = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : (require('../helpers/tpigGateHarness') as any).__cmsCall(String(k))) });
  return { getCmsAdapter: jest.fn(() => adapter), isCmsProvider: () => true };
});
jest.mock('../../services/queueOperationsService', () => ({ captureQueueMetrics: jest.fn(async () => undefined), recordWorkerHeartbeat: jest.fn(async () => undefined) }));
jest.mock('../../services/workerSnapshotShadowHook', () => ({ runWorkerSnapshotShadowHook: jest.fn(async () => undefined) }));
jest.mock('../../services/auditEventService', () => ({ recordAuditEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/externalApi/internalHelpers', () => ({
  ...jest.requireActual('../../services/externalApi/internalHelpers'),
  fetchWithRetry: jest.fn(async () => ({ status: 200, ok: true, json: async () => ({ items: [1] }), text: async () => '{}' })),
  isRateLimited: jest.fn(async () => false),
}));
jest.mock('../../services/externalApi/usageLogging', () => ({ logExternalApiUsage: jest.fn(async () => undefined) }));
jest.mock('../../services/externalApiHealthService', () => ({ updateApiHealth: jest.fn(async () => null) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
// ENTITLEMENT (Agent C 2026-11-29): the executor / hand-out now decide through entitlementDecision; plan entitlement is
// not under test here - the allow-all double is the successor of the checkUsageBeforeExecution: allowed mock above.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../auth/tokenStore', () => ({
  getToken: jest.fn(async () => ({ access_token: 'at' })),
  isTokenExpiringSoon: () => false,
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: jest.fn(async () => null) }));
// G pass (a) round 4 BL-1: platformTokenService reads the connector token itself (a read / decrypt error THROWS instead
// of tokenStore.getToken's null); the decryptor is the spy that proves whether the token was read.
jest.mock('../../auth/encryptionKeyRing', () => ({
  ...jest.requireActual('../../auth/encryptionKeyRing'),
  decryptWithKeyRing: jest.fn((v: string) => v.replace(/^enc:/, '')),
}));
jest.mock('../../db/queries', () => ({ getScheduledPost: jest.fn() }));
jest.mock('../../services/providerReconciliation/providers', () => ({}));
jest.mock('../../services/providerReconciliation/driftDetection', () => ({
  verifyPublishedPost: jest.fn(async (i: { rowId: string; platform: string }) => ({ rowId: i.rowId, platform: i.platform, kind: 'in_sync', shouldEmit: false, diagnostic: 'ok', lookup: null })),
}));
jest.mock('../../services/providerReconciliation/snapshots', () => ({ appendReconciliationSnapshot: jest.fn(async () => undefined) }));
jest.mock('../../services/creator/publishingOrganizationResolver', () => ({
  resolvePublishingOrganization: jest.fn(async () => '11111111-1111-4111-8111-111111111111'),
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
const db = harness.__db;
const ledger = require('../../services/tpig/integrationAgreementLedger');
const catalogue = require('../../services/tpig/agreementCatalogue');
const gov = require('../../services/tpig/governanceService');
const integrationService = require('../../services/integrationService');
const { safeFetch } = require('../../../lib/security/safeFetch');
const registry = require('../../services/cms/registry');
const helpers = require('../../services/externalApi/internalHelpers');
const tokenStore = require('../../auth/tokenStore');
const queries = require('../../db/queries');
const drift = require('../../services/providerReconciliation/driftDetection');
const orgResolver = require('../../services/creator/publishingOrganizationResolver');
const { syncToCrm } = require('../../services/intelligence/outboundCrmSyncService');
const { executeClaimedPublishingJob } = require('../../services/publishingJobService');
const { buildCmsReconciliationReport } = require('../../services/intelligence/cmsReconciliationService');
const { executeWithAccountLoop } = require('../../services/externalApi/execution');
const { makeTenantCredentialPort } = require('../../services/enrichment/providers/credentials');
const platformTokenService = require('../../services/platformTokenService');
const { reconcileRow } = require('../../services/providerReconciliation/reconcileRow');
/* eslint-enable @typescript-eslint/no-var-requires */

const CAT = approvedCatalogue();
let assertSpy: jest.SpyInstance;
beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  for (const m of ['warn', 'info', 'log', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  setTpigMode(undefined);
  db.reset();
  harness.__cmsCalls.length = 0;
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
});
afterAll(() => setTpigMode(undefined));
const enforceNone = () => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [])); };
const enforceAll = () => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all')); };
const offUnread = () => {
  expect(ledger.readTpigRows).not.toHaveBeenCalled();
  expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
};

describe('lead webhook delivery: syncToCrm (webhook_only)', () => {
  const run = () => syncToCrm({ companyId: ORG, provider: 'webhook_only', leadId: 'lead-1', event: 'created', payload: { a: 1 } });
  it('mode unset: resolves the destination as today; ledger never read', async () => {
    const r = await run();
    expect(integrationService.getIntegrations).toHaveBeenCalledWith(ORG, 'lead_webhook');
    expect(r.status).toBe('not_configured');
    offUnread();
  });
  it('enforce, no acceptance: refused with the TPIG reason recorded; destination never resolved, nothing sent', async () => {
    enforceNone();
    const r = await run();
    expect(r).toMatchObject({ status: 'refused', retryable: false });
    expect(r.detail).toContain('TPIG_AGREEMENT_REQUIRED:webhook:lead_webhook');
    expect(integrationService.getIntegrations).not.toHaveBeenCalled();
    expect(safeFetch).not.toHaveBeenCalled();
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await run();
    expect(integrationService.getIntegrations).toHaveBeenCalled();
  });
});

describe('CMS publishing: executeClaimedPublishingJob', () => {
  const job = () => ({
    id: 'job-1', company_id: ORG, provider: 'wordpress', job_type: 'create_post', status: 'processing', locked_by: 'w1',
    locked_at: '2027-03-01T00:00:00.000Z', attempt_count: 0, max_attempts: 3, request_payload: {}, blog_id: 'b1',
    website_id: 'web-1', connection_id: 'conn-1', integration_id: 'int-1',
  });
  beforeEach(() => db.set('publishing_jobs', job()));
  it('mode unset: the attempt is recorded and the run reaches the CMS adapter as today; ledger never read', async () => {
    await executeClaimedPublishingJob(job(), 'w1');
    expect(db.writes().some((w: any) => w.table === 'publishing_attempts' && w.op === 'insert')).toBe(true);
    offUnread();
  });
  it('enforce, no acceptance: no attempt, no adapter, job dead-lettered with the TPIG reason (nothing deleted)', async () => {
    enforceNone();
    const r = await executeClaimedPublishingJob(job(), 'w1');
    expect(r.success).toBe(false);
    expect(r.message).toContain('TPIG_AGREEMENT_REQUIRED:cms:wordpress');
    expect(registry.getCmsAdapter).not.toHaveBeenCalled();
    expect(db.writes().some((w: any) => w.table === 'publishing_attempts')).toBe(false);
    expect(db.writes().some((w: any) => w.op === 'delete')).toBe(false);
    expect(db.payloads('publishing_jobs').some((p: any) => p.failure_category === 'validation' && String(p.last_error).includes('TPIG_AGREEMENT_REQUIRED'))).toBe(true);
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await executeClaimedPublishingJob(job(), 'w1');
    expect(db.writes().some((w: any) => w.table === 'publishing_attempts' && w.op === 'insert')).toBe(true);
  });
});

describe('CMS reads: buildCmsReconciliationReport', () => {
  beforeEach(() => db.set('company_integrations', { id: 'int-1', company_id: ORG, type: 'ghost', website_id: 'w', website_connection_id: 'c', config: {}, non_secret_config: {} }));
  it('mode unset: the live CMS is read as today; ledger never read', async () => {
    await buildCmsReconciliationReport(ORG);
    expect(harness.__cmsCalls).toContain('getTags');
    offUnread();
  });
  it('enforce, no acceptance: the integration is skipped (reason logged); the CMS is never called', async () => {
    enforceNone();
    await buildCmsReconciliationReport(ORG);
    expect(harness.__cmsCalls).toEqual([]);
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, entryPoint: 'integration:ghost' });
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await buildCmsReconciliationReport(ORG);
    expect(harness.__cmsCalls).toContain('getTags');
  });
});

describe('custom API execution: executeWithAccountLoop', () => {
  const run = (companyOwner: string | null) => executeWithAccountLoop({
    source: { id: 'src-1', name: 'Tenant API', company_id: companyOwner, rate_limit_per_min: 60 },
    allAccounts: [],
    buildRequestFn: () => ({ details: { url: 'https://api.example.test/x', method: 'GET', headers: {} }, missingEnv: [] }),
    usageUserId: 'u', feature: null, companyId: companyOwner, recordHealth: false,
  });
  it('mode unset: the request is made as today; ledger never read', async () => {
    await run(ORG);
    expect(helpers.fetchWithRetry).toHaveBeenCalled();
    offUnread();
  });
  it('enforce, no acceptance: a company-owned source is not called', async () => {
    enforceNone();
    const r = await run(ORG);
    expect(r).toMatchObject({ success: false, clientError: true });
    expect(helpers.fetchWithRetry).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'custom_api:tenant_defined' });
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await run(ORG);
    expect(helpers.fetchWithRetry).toHaveBeenCalled();
  });
  it('a platform-owned catalogue source (company_id null) is not a tenant integration: not gated', async () => {
    enforceNone();
    await run(null);
    expect(helpers.fetchWithRetry).toHaveBeenCalled();
    expect(assertSpy).not.toHaveBeenCalled();
  });
});

describe('data-vendor key use: tenantCredentialPort.resolveCredential', () => {
  const read = jest.fn(async () => ({ api_key: 'vendor-key' }));
  const port = () => makeTenantCredentialPort({ read });
  it('mode unset: the key is returned as today; ledger never read', async () => {
    expect(await port().resolveCredential({ organizationId: ORG, providerId: 'apollo' })).toBe('vendor-key');
    offUnread();
  });
  it('enforce, no acceptance: withheld (no credential -> no vendor call); the store is not even read', async () => {
    enforceNone();
    expect(await port().resolveCredential({ organizationId: ORG, providerId: 'apollo' })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, entryPoint: 'lead_source:apollo' });
  });
  it('enforce, accepted: returned (control); status REPORTING stays ungated', async () => {
    enforceAll();
    expect(await port().resolveCredential({ organizationId: ORG, providerId: 'apollo' })).toBe('vendor-key');
    enforceNone();
    expect(await port().resolveCredentialState({ organizationId: ORG, providerId: 'apollo' })).toEqual({ kind: 'present', value: 'vendor-key' });
  });
});

describe('community connector use: platformTokenService.getToken', () => {
  beforeEach(() => {
    db.set('user_company_roles', { user_id: 'u1' });
    db.set('social_accounts', { id: 'acc-ig', access_token: 'enc:at', refresh_token: null, token_expires_at: null, is_active: true });
    (require('../../auth/encryptionKeyRing').decryptWithKeyRing as jest.Mock).mockClear();
  });
  it('mode unset: the account token is read as today; ledger never read', async () => {
    const t = await platformTokenService.getToken(ORG, ORG, 'instagram');
    expect(t).toMatchObject({ access_token: 'at', social_account_id: 'acc-ig' });
    expect(require('../../auth/encryptionKeyRing').decryptWithKeyRing).toHaveBeenCalledWith('enc:at');
    offUnread();
  });
  it('enforce, no acceptance: "no token" (callers skip); the token is never read; Instagram maps to community:meta', async () => {
    enforceNone();
    expect(await platformTokenService.getToken(ORG, ORG, 'instagram')).toBeNull();
    expect(require('../../auth/encryptionKeyRing').decryptWithKeyRing).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'community:meta' });
  });
  it('enforce, accepted: returned (control)', async () => {
    enforceAll();
    expect(await platformTokenService.getToken(ORG, ORG, 'reddit')).toMatchObject({ access_token: 'at' });
  });
});

describe('provider reconciliation: reconcileRow', () => {
  beforeEach(() => queries.getScheduledPost.mockResolvedValue({ id: 'sp-1', platform: 'twitter', platform_post_id: 'tw-1', social_account_id: 'acc-1' }));
  it('mode unset: verifies against the provider as today; the company is not even resolved; ledger never read', async () => {
    const r = await reconcileRow({ rowId: 'sp-1' });
    expect(r.ran).toBe(true);
    expect(drift.verifyPublishedPost).toHaveBeenCalled();
    expect(orgResolver.resolvePublishingOrganization).not.toHaveBeenCalled();
    offUnread();
  });
  it('enforce, no acceptance: not run (reason recorded); the provider is never queried', async () => {
    enforceNone();
    const r = await reconcileRow({ rowId: 'sp-1' });
    expect(r).toMatchObject({ ran: false, reason: 'integration_agreement' });
    expect(r.detail).toContain('TPIG_AGREEMENT_REQUIRED:social:x');
    expect(drift.verifyPublishedPost).not.toHaveBeenCalled();
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledWith({ socialAccountId: 'acc-1' });
  });
  it('enforce, unresolvable company: fails closed', async () => {
    enforceAll();
    orgResolver.resolvePublishingOrganization.mockResolvedValueOnce(null);
    const r = await reconcileRow({ rowId: 'sp-1' });
    expect(r).toMatchObject({ ran: false, reason: 'integration_agreement' });
    expect(r.detail).toContain('tenant_unresolved');
  });
  it('enforce, accepted: runs (control)', async () => {
    enforceAll();
    expect((await reconcileRow({ rowId: 'sp-1' })).ran).toBe(true);
  });
});
