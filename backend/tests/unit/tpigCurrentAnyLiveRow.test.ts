/**
 * TPIG option (i), owner-approved 2026-12-08: an acceptance is CURRENT when ANY live (revoked_at IS NULL) acceptance's
 * (consent_version, metadata.text_sha256) equals the catalogue's CURRENT (version, textSha256) - the same key as the
 * database index uq_consent_tpig_live_version (20270316000100) - not only when the NEWEST row does. One shared rule
 * (governanceService.findCurrentAcceptance) used by decideFromRows, the acceptance pre-check and the history view.
 * When no live row matches, every other state is decided from the newest row exactly as before.
 *
 * Pins (each red before the change, or a control that must stay as it was):
 *  (1) revert loop: live A, then live B (text changed), catalogue back to A -> current; a new accept is refused
 *      already_accepted_current_version (the DB would answer TP410 for it anyway);
 *  (2) a live acceptance of a NON-current text is never current;
 *  (3) catalogue A + live A + B withdrawn -> current; catalogue B + only A live (B withdrawn, A the newer row) -> text_changed;
 *  (4) a withdrawn row matching the current pair is never current (newest withdrawn and no live match -> withdrawn).
 */
import { loadAgreementCatalogue, parseAgreement } from '../../services/tpig/agreementCatalogue';
import { decideFromRows } from '../../services/tpig/governanceService';
import { type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { acceptIntegrationAgreement } from '../../services/tpig/acceptanceService';
import { buildHistoryEntries, type ConsentRowWithPlatform } from '../../services/tpig/agreementHistoryService';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-03-15T12:00:00.000Z');
const ID_A = '44444444-4444-4444-8444-44444444000a';
const ID_B = '44444444-4444-4444-8444-44444444000b';

const source = (body: string) => ({
  agreementId: 'provider-social-linkedin', kind: 'provider', providerKey: 'social:linkedin', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'LinkedIn test agreement',
  sections: [{ heading: 'Synthetic', body }], scopes: ['openid'],
});
const textA = parseAgreement(source('Text A.') as never);
const textB = parseAgreement(source('Text B, changed.') as never);
const catA = loadAgreementCatalogue(catalogueJson as never, [source('Text A.')] as never);
const catB = loadAgreementCatalogue(catalogueJson as never, [source('Text B, changed.')] as never);

const row = (id: string, sha: string, grantedAt: string, revokedAt: string | null = null, version = 'v1'): TpigLedgerRow => ({
  id, consent_version: version, granted_by: ADMIN, granted_at: grantedAt, revoked_at: revokedAt, scope_snapshot: ['openid'],
  metadata: { agreement_id: 'provider-social-linkedin', agreement_status: 'approved', text_sha256: sha, idempotency_key: `${ADMIN}:${id}` },
});
const decide = (a: typeof textA, rows: TpigLedgerRow[]) => decideFromRows({ agreement: a, providerKey: 'social:linkedin', rows, now: NOW });
const accept = (c: typeof catA, a: typeof textA, rows: TpigLedgerRow[], record: jest.Mock) => acceptIntegrationAgreement({
  organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:linkedin', shownVersion: 'v1', shownTextSha256: a.textSha256,
  legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-new-0001',
}, { catalogue: c, isAdmin: async () => true, readRows: async () => rows, record, now: () => NOW });
const ok = { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' };
const withPlatform = (r: TpigLedgerRow): ConsentRowWithPlatform =>
  ({ ...r, platform: 'tpig:social:linkedin', capability: 'tpig_provider_agreement', revoked_by: r.revoked_at ? ADMIN : null });

describe('option (i): current = ANY live row matching the current (version, text)', () => {
  it('scenario check: the two texts really differ', () => {
    expect(textA.textSha256).not.toBe(textB.textSha256);
  });

  it('(1) revert loop: live A, then live B, catalogue back to A -> current (A), and a new accept is refused as already accepted', async () => {
    const rows = [row(ID_B, textB.textSha256, '2027-03-10T00:00:00Z'), row(ID_A, textA.textSha256, '2027-03-02T00:00:00Z')];
    const d = decide(textA, rows);
    expect(d.state).toBe('current');
    expect(d.allowed).toBe(true);
    expect(d.consentRecordId).toBe(ID_A);
    const record = jest.fn(async () => ok);
    const e = await accept(catA, textA, rows, record).catch((x) => x);
    expect(e.code).toBe('already_accepted_current_version');
    expect(record).not.toHaveBeenCalled();
    // CONTROL: catalogue still at B -> B is current through the newest row as before (unchanged)
    expect(decide(textB, rows)).toMatchObject({ state: 'current', consentRecordId: ID_B });
  });

  it('(1) history: in the revert loop the CURRENT row is A (not the newest B); B is superseded', () => {
    const rows = [row(ID_B, textB.textSha256, '2027-03-10T00:00:00Z'), row(ID_A, textA.textSha256, '2027-03-02T00:00:00Z')].map(withPlatform);
    const h = buildHistoryEntries(rows, [], catA, NOW);
    const byId = Object.fromEntries(h.map((e) => [e.consentRecordId, e]));
    expect(byId[ID_A].status).toBe('current');
    expect(byId[ID_A].decisionState).toBe('current');
    expect(byId[ID_B].status).toBe('superseded');
    // CONTROL: catalogue at B -> B current, A superseded (as before)
    const hb = Object.fromEntries(buildHistoryEntries(rows, [], catB, NOW).map((e) => [e.consentRecordId, e]));
    expect([hb[ID_B].status, hb[ID_A].status]).toEqual(['current', 'superseded']);
  });

  it('(2) a live acceptance of a NON-current text is never current (text_changed); a new accept is allowed', async () => {
    const rows = [row(ID_B, textB.textSha256, '2027-03-10T00:00:00Z')];
    expect(decide(textA, rows).state).toBe('text_changed');
    const record = jest.fn(async () => ok);
    await expect(accept(catA, textA, rows, record)).resolves.toMatchObject({ replayed: false });
    expect(record).toHaveBeenCalledTimes(1);
    // ... nor is a live acceptance of an older version at the same text
    expect(decide(textA, [row(ID_A, textA.textSha256, '2027-03-02T00:00:00Z', null, 'v0')]).state).not.toBe('current');
  });

  it('(3) catalogue A + live A + B withdrawn -> current, whichever is newer', () => {
    // B (withdrawn) is the NEWEST row: before option (i) this was 'withdrawn'
    const withdrawnNewest = [row(ID_B, textB.textSha256, '2027-03-10T00:00:00Z', '2027-03-11T00:00:00Z'), row(ID_A, textA.textSha256, '2027-03-02T00:00:00Z')];
    expect(decide(textA, withdrawnNewest)).toMatchObject({ state: 'current', consentRecordId: ID_A });
    const aNewest = [row(ID_A, textA.textSha256, '2027-03-10T00:00:00Z'), row(ID_B, textB.textSha256, '2027-03-02T00:00:00Z', '2027-03-05T00:00:00Z')];
    expect(decide(textA, aNewest)).toMatchObject({ state: 'current', consentRecordId: ID_A });
  });

  it('(3) catalogue B + only A live (B withdrawn earlier, A the newer row) -> text_changed (newest-row rule, unchanged)', () => {
    const rows = [row(ID_A, textA.textSha256, '2027-03-10T00:00:00Z'), row(ID_B, textB.textSha256, '2027-03-02T00:00:00Z', '2027-03-05T00:00:00Z')];
    expect(decide(textB, rows).state).toBe('text_changed');
  });

  it('(4) a WITHDRAWN row matching the current pair is never current: newest withdrawn, no live match -> withdrawn', async () => {
    const rows = [row(ID_A, textA.textSha256, '2027-03-10T00:00:00Z', '2027-03-11T00:00:00Z')];
    expect(decide(textA, rows)).toMatchObject({ state: 'withdrawn', allowed: false });
    const two = [row(ID_A, textA.textSha256, '2027-03-10T00:00:00Z', '2027-03-11T00:00:00Z'), row(ID_B, textA.textSha256, '2027-03-02T00:00:00Z', '2027-03-03T00:00:00Z')];
    expect(decide(textA, two).state).toBe('withdrawn');
    // a withdrawn match never blocks a new acceptance
    const record = jest.fn(async () => ok);
    await expect(accept(catA, textA, rows, record)).resolves.toMatchObject({ replayed: false });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: no rows -> required; a draft agreement is never current even with a matching live row', () => {
    expect(decide(textA, []).state).toBe('required');
    const draft = parseAgreement({ ...source('Text A.'), status: 'draft' } as never);
    expect(decide(draft, [row(ID_A, textA.textSha256, '2027-03-02T00:00:00Z')]).state).toBe('draft_agreement');
  });
});
