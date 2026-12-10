/**
 * Independent-review fixes (CT integration): SF-5 (no acceptance from a non-production runtime pointed at the
 * Production database), SF-1 (a reused idempotency key for a different acceptance is a 409; a replay answers with the
 * STORED agreement), and the request nit (no admin request for an agreement that cannot be accepted).
 */
const mockRpc = jest.fn();
jest.mock('../../db/writeOwner', () => ({
  ownedDbRpc: (...a: unknown[]) => mockRpc(...a),
  ownedDbTable: () => { throw new Error('no table access expected in this test'); },
}));

import { tpigAcceptanceEnabled, acceptRefusalStatus, requestRefusalStatus } from '../../services/tpig/governanceRouteSupport';
import { recordTpigAcceptance, TpigLedgerWriteFailed } from '../../services/tpig/integrationAgreementLedger';
import { acceptIntegrationAgreement, requestAgreementFromAdmins, TpigAcceptRefused, TpigRequestRefused } from '../../services/tpig/acceptanceService';
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';

it('the Production project ref is the first CERT_FAKE_PROD_MARKERS entry', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  expect(require('../../services/tpig/governanceRouteSupport').TPIG_PROD_PROJECT_REF).toBe('klkiseupptzbecbxwrky');
});

describe('SF-5: tpigAcceptanceEnabled refuses a non-production runtime on the Production database', () => {
  const PROD_URL = 'https://klkiseupptzbecbxwrky.supabase.co';
  it.each([
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', SUPABASE_URL: PROD_URL }, false],
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', NEXT_PUBLIC_SUPABASE_URL: PROD_URL, VERCEL_ENV: 'preview' }, false],
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', DATABASE_URL: 'postgres://postgres.klkiseupptzbecbxwrky@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' }, false],
    // re-review N-6: another project on the same regional pooler is NOT Production.
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', DATABASE_URL: 'postgres://postgres.stagingref000000000@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres' }, true],
    // re-review SF-5: a pulled production env file (VERCEL_ENV=production, no serverless marker) on a laptop is refused.
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', SUPABASE_URL: PROD_URL, VERCEL_ENV: 'production', VERCEL: '1' }, false],
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', SUPABASE_URL: PROD_URL, VERCEL_ENV: 'production', AWS_LAMBDA_FUNCTION_NAME: 'fn' }, true],
    [{ TPIG_ACCEPTANCE_ENABLED: 'true', SUPABASE_URL: 'https://placeholder.supabase.co' }, true],
    [{ TPIG_ACCEPTANCE_ENABLED: 'TRUE', SUPABASE_URL: 'https://placeholder.supabase.co' }, false],
    [{ SUPABASE_URL: PROD_URL, VERCEL_ENV: 'production', AWS_LAMBDA_FUNCTION_NAME: 'fn' }, false],
  ])('%p -> %p', (env, expected) => {
    expect(tpigAcceptanceEnabled(env as Record<string, string>)).toBe(expected);
  });
});

describe('SF-1: idempotency', () => {
  beforeEach(() => mockRpc.mockReset());
  it('TP409 from the database maps to idempotency_conflict -> 409', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: 'TP409', message: 'x' } });
    const e = await recordTpigAcceptance({} as never).catch((x) => x);
    expect(e).toBeInstanceOf(TpigLedgerWriteFailed);
    expect(e.reason).toBe('idempotency_conflict');
    expect(acceptRefusalStatus('idempotency_conflict')).toBe(409);
    // CONTROL: any other error is write_failed, 42501 is not_company_admin.
    mockRpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'x' } });
    expect((await recordTpigAcceptance({} as never).catch((x) => x)).reason).toBe('write_failed');
    mockRpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'x' } });
    expect((await recordTpigAcceptance({} as never).catch((x) => x)).reason).toBe('not_company_admin');
  });

  it('a replay answers with the STORED agreement id/version from the database', async () => {
    const li = { agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v2', status: 'approved',
      publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'T', sections: [{ heading: 'S', body: 'B' }], scopes: [] };
    const c = loadAgreementCatalogue(catalogueJson as never, [li] as never);
    const a = parseAgreement(li as never);
    mockRpc.mockResolvedValue({ data: { replayed: true, consent_record_id: '66666666-6666-4666-8666-666666666666',
      document_id: '77777777-7777-4777-8777-777777777777', agreement_id: 'provider-social-linkedin', agreement_version: 'v1' }, error: null });
    const r = await acceptIntegrationAgreement({
      organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:linkedin', shownVersion: 'v2', shownTextSha256: a.textSha256,
      legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-00000001',
    }, { catalogue: c, isAdmin: async () => true, readRows: async () => [] });
    expect(r).toMatchObject({ replayed: true, agreementVersion: 'v1' });
    // the payload carried the display name as accepted (renderer nit)
    expect((mockRpc.mock.calls[0][1] as { p: Record<string, unknown> }).p.provider_display_name).toBe('LinkedIn');
  });

  it('idempotency_conflict surfaces as a TpigAcceptRefused', async () => {
    const li = { agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v1', status: 'approved',
      publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'T', sections: [{ heading: 'S', body: 'B' }], scopes: [] };
    const c = loadAgreementCatalogue(catalogueJson as never, [li] as never);
    const a = parseAgreement(li as never);
    mockRpc.mockResolvedValue({ data: null, error: { code: 'TP409', message: 'x' } });
    const e = await acceptIntegrationAgreement({
      organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:linkedin', shownVersion: 'v1', shownTextSha256: a.textSha256,
      legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-00000001',
    }, { catalogue: c, isAdmin: async () => true, readRows: async () => [] }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigAcceptRefused);
    expect(e.code).toBe('idempotency_conflict');
  });
});

describe('request nit: no admin request for an agreement that cannot be accepted', () => {
  it('a provider whose agreement is a draft (repository catalogue) is refused before any read; -> 409', async () => {
    const isMember = jest.fn(async () => true);
    const e = await requestAgreementFromAdmins({ organizationId: ORG, userId: ADMIN, providerKey: 'crm:hubspot' }, { isMember }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigRequestRefused);
    expect(e.code).toBe('agreement_not_approved');
    expect(isMember).not.toHaveBeenCalled();
    expect(requestRefusalStatus('agreement_not_approved')).toBe(409);
  });
});
