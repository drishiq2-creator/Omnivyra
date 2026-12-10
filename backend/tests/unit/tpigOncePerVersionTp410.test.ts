/**
 * 20270316000100 tpig_acceptance_once_per_version: the database backstop for "no second acceptance of the same, current
 * version". Two concurrent accepts of the same version and text under DIFFERENT idempotency keys both pass the app's
 * read (acceptanceService: decideFromRows is not yet 'current' for either); the partial unique index
 * uq_consent_tpig_live_version then refuses the second one inside public.tpig_record_acceptance, which raises SQLSTATE
 * TP410 'tpig_record_acceptance: already_accepted_current_version'. PostgREST surfaces it as error.code 'TP410'.
 *
 * The app must answer it exactly like its own once-per-version refusal: TpigAcceptRefused('already_accepted_current_version')
 * -> 409. Before this change a TP410 fell through to 'write_failed' (503, "try again"), which is wrong: the acceptance
 * the company holds is real and a retry can never succeed. Controls: TP409 / 42501 / any other code are unchanged.
 */
const mockRpc = jest.fn();
jest.mock('../../db/writeOwner', () => ({
  ownedDbRpc: (...a: unknown[]) => mockRpc(...a),
  ownedDbTable: () => { throw new Error('no table access expected in this test'); },
}));

import { recordTpigAcceptance, TpigLedgerWriteFailed, type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { acceptIntegrationAgreement, TpigAcceptRefused } from '../../services/tpig/acceptanceService';
import { acceptRefusalStatus } from '../../services/tpig/governanceRouteSupport';
import { decideFromRows } from '../../services/tpig/governanceService';
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-03-15T12:00:00.000Z');
const li = { agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'T', sections: [{ heading: 'S', body: 'B' }], scopes: [] };
const c = loadAgreementCatalogue(catalogueJson as never, [li] as never);
const a = parseAgreement(li as never);
const input = {
  organizationId: ORG, userId: ADMIN, kind: 'provider' as const, providerKey: 'social:linkedin', shownVersion: 'v1', shownTextSha256: a.textSha256,
  legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-00000002',
};
const dbError = (code: string) => ({ data: null, error: { code, message: `tpig_record_acceptance: ${code}` } });
const recordReason = async (code: string) => ((await recordTpigAcceptance({} as never).catch((x) => x)) as TpigLedgerWriteFailed).reason;

describe('20270316000100: TP410 from tpig_record_acceptance', () => {
  beforeEach(() => mockRpc.mockReset());

  it('the recorder maps TP410 to already_accepted_current_version', async () => {
    mockRpc.mockResolvedValue(dbError('TP410'));
    const e = await recordTpigAcceptance({} as never).catch((x) => x);
    expect(e).toBeInstanceOf(TpigLedgerWriteFailed);
    expect(e.reason).toBe('already_accepted_current_version');
  });

  it('the race: the app read sees NO current acceptance, the database refuses with TP410 -> TpigAcceptRefused already_accepted_current_version (409)', async () => {
    const rows: TpigLedgerRow[] = [];
    // the scenario EXISTS: the app's own check lets this request through (nothing current yet), so only the DB can refuse
    expect(decideFromRows({ agreement: a, providerKey: 'social:linkedin', rows, now: NOW }).state).not.toBe('current');
    mockRpc.mockResolvedValue(dbError('TP410'));
    const e = await acceptIntegrationAgreement(input, { catalogue: c, isAdmin: async () => true, readRows: async () => rows, now: () => NOW })
      .catch((x) => x);
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc.mock.calls[0][0]).toBe('tpig_record_acceptance');
    expect(e).toBeInstanceOf(TpigAcceptRefused);
    expect(e.code).toBe('already_accepted_current_version');
    expect(acceptRefusalStatus(e.code)).toBe(409);
  });

  it('CONTROL: TP409 / 42501 / other codes map exactly as before', async () => {
    mockRpc.mockResolvedValue(dbError('TP409'));
    expect(await recordReason('TP409')).toBe('idempotency_conflict');
    mockRpc.mockResolvedValue(dbError('42501'));
    expect(await recordReason('42501')).toBe('not_company_admin');
    for (const code of ['23505', '23514', 'P0001', 'TP411', 'tp410', '']) {
      mockRpc.mockResolvedValue(dbError(code));
      expect([code, await recordReason(code)]).toEqual([code, 'write_failed']);
    }
    mockRpc.mockResolvedValue({ data: null, error: { message: 'no code at all' } });
    expect(await recordReason('none')).toBe('write_failed');
  });

  it('CONTROL: through the service, TP409 is still idempotency_conflict and an unknown error still write_failed', async () => {
    const deps = { catalogue: c, isAdmin: async () => true, readRows: async () => [] as TpigLedgerRow[], now: () => NOW };
    mockRpc.mockResolvedValue(dbError('TP409'));
    expect((await acceptIntegrationAgreement(input, deps).catch((x) => x)).code).toBe('idempotency_conflict');
    mockRpc.mockResolvedValue(dbError('23505'));
    expect((await acceptIntegrationAgreement(input, deps).catch((x) => x)).code).toBe('write_failed');
    // green control: a recorded acceptance is returned
    mockRpc.mockResolvedValue({ data: { replayed: false, consent_record_id: '66666666-6666-4666-8666-666666666666',
      document_id: '77777777-7777-4777-8777-777777777777', agreement_id: 'provider-social-linkedin', agreement_version: 'v1' }, error: null });
    expect(await acceptIntegrationAgreement(input, deps)).toMatchObject({ replayed: false, agreementVersion: 'v1' });
  });
});
