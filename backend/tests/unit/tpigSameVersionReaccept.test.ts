/**
 * SN B1 (gap analysis §2(c)/§4 "once per version"): the server refuses a SECOND acceptance of the SAME agreement
 * version when the company already holds a current, non-withdrawn acceptance of it (only the UI used to hide the
 * button; a new idempotency key recorded a second acceptance). Code: 'already_accepted_current_version' (409).
 *
 * "Current" is THE governance rule (governanceService.decideFromRows): the newest row for (company, provider), not
 * withdrawn, an approved acceptance of this agreement at this version and text. The SAME idempotency key still replays
 * exactly as before (the database answers the stored acceptance). Every refusal asserts its scenario exists first
 * (decideFromRows really says 'current') and has an accepted control.
 */
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import { decideFromRows } from '../../services/tpig/governanceService';
import { LEDGER_UNREADABLE, type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { acceptIntegrationAgreement, TpigAcceptRefused } from '../../services/tpig/acceptanceService';
import { acceptRefusalStatus } from '../../services/tpig/governanceRouteSupport';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const ADMIN_2 = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2027-03-15T12:00:00.000Z');

const approved = (over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'LinkedIn test agreement',
  sections: [{ heading: 'Synthetic', body: 'Synthetic test text.' }], scopes: ['openid', 'w_member_social'], ...over,
});
const cat = (sources: Array<Record<string, unknown>>) =>
  loadAgreementCatalogue(catalogueJson as never, sources as never);
const c = cat([approved()]);
const a = parseAgreement(approved() as never);

const row = (over: Partial<TpigLedgerRow> = {}, metaOver: Record<string, unknown> = {}): TpigLedgerRow => ({
  id: '44444444-4444-4444-8444-444444444444', consent_version: 'v1', granted_by: ADMIN, granted_at: '2027-03-02T00:00:00.000Z',
  revoked_at: null, scope_snapshot: ['openid', 'w_member_social'],
  metadata: { agreement_id: 'provider-social-linkedin', agreement_status: 'approved', text_sha256: a.textSha256,
    idempotency_key: `${ADMIN}:client-key-first`, ...metaOver },
  ...over,
});

const base = {
  organizationId: ORG, userId: ADMIN, kind: 'provider' as const, providerKey: 'social:linkedin', shownVersion: 'v1',
  shownTextSha256: a.textSha256, legalCompanyName: 'Acme Holdings Ltd', authorityConfirmed: true, acceptedByName: 'Ada Admin',
  timezone: 'Asia/Kolkata', idempotencyKey: 'client-key-second',
};
const ok = { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' };

describe('TPIG: no second acceptance of the same, current version', () => {
  it('a current acceptance of v1 exists -> a NEW key is refused already_accepted_current_version (409), nothing recorded', async () => {
    const rows = [row()];
    // the scenario EXISTS: the governance rule says this company's v1 acceptance is current
    expect(decideFromRows({ agreement: a, providerKey: 'social:linkedin', rows, now: NOW }).state).toBe('current');
    const record = jest.fn(async () => ok);
    const readRows = jest.fn(async () => rows);
    const e = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, record, readRows, now: () => NOW }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigAcceptRefused);
    expect(e.code).toBe('already_accepted_current_version');
    expect(acceptRefusalStatus(e.code)).toBe(409);
    expect(record).not.toHaveBeenCalled();
    // read for THIS company and THIS provider's ledger platform
    expect(readRows).toHaveBeenCalledWith(ORG, 'tpig_provider_agreement', 'tpig:social:linkedin');
  });

  it('another Company Admin of the same company is refused too (the acceptance is per company, not per admin)', async () => {
    const record = jest.fn(async () => ok);
    const e = await acceptIntegrationAgreement({ ...base, userId: ADMIN_2 }, { catalogue: c, isAdmin: async () => true, record, readRows: async () => [row()] }).catch((x) => x);
    expect(e.code).toBe('already_accepted_current_version');
    expect(record).not.toHaveBeenCalled();
  });

  it('the SAME idempotency key still REPLAYS through the database exactly as today (not refused)', async () => {
    const replay = { ...ok, replayed: true };
    const record = jest.fn(async () => replay);
    const r = await acceptIntegrationAgreement({ ...base, idempotencyKey: 'client-key-first' }, { catalogue: c, isAdmin: async () => true, record, readRows: async () => [row()] });
    expect(r.replayed).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect((record.mock.calls[0] as unknown as [Record<string, unknown>])[0].idempotency_key).toBe(`${ADMIN}:client-key-first`);
  });

  it.each([
    ['no acceptance yet', []],
    ['the newest acceptance was WITHDRAWN', [row({ revoked_at: '2027-03-10T00:00:00.000Z' })]],
    ['the accepted version is an OLDER one (superseded by v1)', [row({ consent_version: 'v0' })]],
    ['the wording changed under the same version', [row({}, { text_sha256: 'f'.repeat(64) })]],
  ])('CONTROL: %s -> the acceptance is recorded', async (_n, rows) => {
    expect(decideFromRows({ agreement: a, providerKey: 'social:linkedin', rows: rows as TpigLedgerRow[], now: NOW }).state).not.toBe('current');
    const record = jest.fn(async () => ok);
    const r = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, record, readRows: async () => rows as TpigLedgerRow[] });
    expect(r).toMatchObject({ ...ok, agreementVersion: 'v1' });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('an unreadable ledger fails CLOSED: acceptance_state_unreadable (503), nothing recorded', async () => {
    const record = jest.fn(async () => ok);
    const e = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, record, readRows: async () => LEDGER_UNREADABLE }).catch((x) => x);
    expect(e.code).toBe('acceptance_state_unreadable');
    expect(acceptRefusalStatus(e.code)).toBe(503);
    expect(record).not.toHaveBeenCalled();
  });

  it('a non-admin is still refused not_company_admin first (the ledger is never read for them)', async () => {
    const readRows = jest.fn(async () => [row()]);
    const e = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => false, record: jest.fn(), readRows }).catch((x) => x);
    expect(e.code).toBe('not_company_admin');
    expect(readRows).not.toHaveBeenCalled();
  });
});
