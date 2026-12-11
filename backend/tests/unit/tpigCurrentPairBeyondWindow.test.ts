/**
 * The newest-20 window must not hide a current acceptance (coordinator, 2026-12-08). readTpigRows reads the newest 20
 * rows; the DB index uq_consent_tpig_live_version (20270316000100) sees every row. When the window is full and holds no
 * live row at the current (version, text), the decision and the acceptance pre-check consult a BOUNDED read of exactly
 * that pair (readCurrentPairRows: live rows of this company + capability + platform at the current version and text
 * hash, newest first, small cap). Unreadable -> fail closed, exactly as an unreadable window.
 */
const mockTable = jest.fn();
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (...a: unknown[]) => mockTable(...a),
  ownedDbRpc: () => { throw new Error('no rpc expected'); },
}));

import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import * as ledger from '../../services/tpig/integrationAgreementLedger';
import { LEDGER_UNREADABLE, type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { decideIntegrationAgreement } from '../../services/tpig/governanceService';
import { acceptIntegrationAgreement } from '../../services/tpig/acceptanceService';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-03-15T12:00:00.000Z');
const source = (body: string) => ({
  agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'LinkedIn test agreement',
  sections: [{ heading: 'Synthetic', body }], scopes: ['openid'],
});
const a = parseAgreement(source('Text A.') as never);
const c = loadAgreementCatalogue(catalogueJson as never, [source('Text A.')] as never);
const OTHER = 'f'.repeat(64);
const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
const row = (n: number, sha: string, revoked: boolean): TpigLedgerRow => ({
  id: id(n), consent_version: 'v1', granted_by: ADMIN, granted_at: new Date(Date.UTC(2027, 1, 1) + n * 3_600_000).toISOString(),
  revoked_at: revoked ? '2027-03-14T00:00:00.000Z' : null, scope_snapshot: ['openid'],
  metadata: { agreement_id: 'provider-social-linkedin', agreement_status: 'approved', text_sha256: sha, idempotency_key: `${ADMIN}:k${n}` },
});
// 25 rows, newest first: 24 newer rows of ANOTHER text (newest is live -> 'text_changed' by the newest-row rule),
// and the OLDEST row (n = 1) is the live acceptance of the CURRENT text.
const all: TpigLedgerRow[] = [...Array.from({ length: 24 }, (_, i) => row(25 - i, OTHER, i !== 0)), row(1, a.textSha256, false)];
const window20 = all.slice(0, 20);
const oldest = all[24];

const decide = (readPair: unknown) => decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:linkedin' },
  { catalogue: c, read: async () => window20, readPair: readPair as never, now: () => NOW } as never);
const accept = (readPair: unknown, record: jest.Mock) => acceptIntegrationAgreement({
  organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:linkedin', shownVersion: 'v1', shownTextSha256: a.textSha256,
  legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-new-0001',
}, { catalogue: c, isAdmin: async () => true, readRows: async () => window20, readPair, record, now: () => NOW } as never);
const ok = { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' };

describe('the current acceptance beyond the newest-20 window', () => {
  it('scenario exists: 25 rows, the window holds 20 and NOT the oldest (the only live row at the current text)', () => {
    expect(all).toHaveLength(25);
    expect(window20.some((r) => r.id === oldest.id)).toBe(false);
    expect(oldest).toMatchObject({ revoked_at: null, metadata: { text_sha256: a.textSha256 } });
  });

  it('the matching live row is the OLDEST -> current, via the bounded pair read', async () => {
    const readPair = jest.fn(async () => [oldest]);
    const d = await decide(readPair);
    expect(d).toMatchObject({ state: 'current', allowed: true, consentRecordId: oldest.id });
    expect(readPair).toHaveBeenCalledWith(ORG, 'tpig_provider_agreement', 'tpig:social:linkedin', 'v1', a.textSha256);
  });

  it('the pre-check refuses a re-accept as already accepted (the DB would answer TP410)', async () => {
    const record = jest.fn(async () => ok);
    const e = await accept(jest.fn(async () => [oldest]), record).catch((x) => x);
    expect(e.code).toBe('already_accepted_current_version');
    expect(record).not.toHaveBeenCalled();
  });

  it('CONTROL: no matching live row -> the newest-row decision as today (text_changed), and the accept is recorded', async () => {
    expect((await decide(jest.fn(async () => []))).state).toBe('text_changed');
    const record = jest.fn(async () => ok);
    await expect(accept(jest.fn(async () => []), record)).resolves.toMatchObject({ replayed: false });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('the pair read FAILS -> fail closed: unreadable decision; the accept is refused acceptance_state_unreadable', async () => {
    expect(await decide(jest.fn(async () => LEDGER_UNREADABLE))).toMatchObject({ state: 'unreadable', allowed: false });
    const record = jest.fn(async () => ok);
    const e = await accept(jest.fn(async () => LEDGER_UNREADABLE), record).catch((x) => x);
    expect(e.code).toBe('acceptance_state_unreadable');
    expect(record).not.toHaveBeenCalled();
  });

  it('CONTROL: a window with fewer than 20 rows is complete -> no pair read', async () => {
    const readPair = jest.fn(async () => [oldest]);
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:linkedin' },
      { catalogue: c, read: async () => all.slice(20), readPair, now: () => NOW } as never);
    expect(d).toMatchObject({ state: 'current', consentRecordId: oldest.id });
    expect(readPair).not.toHaveBeenCalled();
  });
});

describe('readCurrentPairRows: the bounded read, through the same ownedDbTable path as readTpigRows', () => {
  const builder = (res: unknown) => {
    const calls: Array<[string, unknown[]]> = [];
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'order', 'limit']) {
      b[m] = (...args: unknown[]) => { calls.push([m, args]); return m === 'limit' ? Promise.resolve(res) : b; };
    }
    return { b, calls };
  };

  it('filters exactly: company, capability, platform, version, text hash, live; newest first; bounded', async () => {
    const { b, calls } = builder({ data: [oldest], error: null, status: 200 });
    mockTable.mockReturnValue(b);
    const read = (ledger as Record<string, unknown>).readCurrentPairRows as (...x: unknown[]) => Promise<unknown>;
    expect(typeof read).toBe('function');
    await expect(read(ORG, 'tpig_provider_agreement', 'tpig:social:linkedin', 'v1', a.textSha256)).resolves.toEqual([oldest]);
    expect(mockTable).toHaveBeenCalledWith('consent_records');
    expect(calls).toEqual(expect.arrayContaining([
      ['eq', ['organization_id', ORG]], ['eq', ['capability', 'tpig_provider_agreement']], ['eq', ['platform', 'tpig:social:linkedin']],
      ['eq', ['consent_version', 'v1']], ['eq', ['metadata->>text_sha256', a.textSha256]], ['is', ['revoked_at', null]],
      ['order', ['granted_at', { ascending: false }]],
    ]));
    const lim = calls.find(([m]) => m === 'limit')![1][0] as number;
    expect(lim).toBeGreaterThanOrEqual(1);
    expect(lim).toBeLessThanOrEqual(5);
  });

  it('an error, a blank 204 or a throw is UNREADABLE (never [] = "not current")', async () => {
    const read = (ledger as Record<string, unknown>).readCurrentPairRows as (...x: unknown[]) => Promise<unknown>;
    for (const res of [{ data: null, error: { message: 'x' }, status: 500 }, { data: null, error: null, status: 204 }]) {
      mockTable.mockReturnValue(builder(res).b);
      expect(await read(ORG, 'tpig_provider_agreement', 'tpig:social:linkedin', 'v1', a.textSha256)).toBe(LEDGER_UNREADABLE);
    }
    mockTable.mockImplementation(() => { throw new Error('boom'); });
    expect(await read(ORG, 'tpig_provider_agreement', 'tpig:social:linkedin', 'v1', a.textSha256)).toBe(LEDGER_UNREADABLE);
  });
});
