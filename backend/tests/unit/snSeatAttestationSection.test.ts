/**
 * SN switch-on §3 (CT design approved 2026-12-11; G N2 on P1b): the Company Admin seat attestation wording IS the approved
 * Sales Navigator agreement's `seat_attestation` section - not a separate 'proposed' text.
 *   - text      = heading + "\n\n" + body of THE section carrying role 'seat_attestation'
 *   - hash      = sha256(text)                                   (consent_text_hash)
 *   - version   = `<agreementVersion>.<first 12 hex of the hash>` (consent_text_version; 060 CHECK ^[a-z0-9][a-z0-9._-]{0,63}$)
 *     so a moved / edited section CHANGES the version by construction (G N2: the agreement fingerprint does not cover the role)
 *   - draft / placeholder / missing section / an unfit version / an unreadable catalogue -> NO attestation
 *     (ATTESTATION_TEXT_UNAVAILABLE)
 *   - the currency check: an attestation counts only while its stored version equals the CURRENT section version - a moved or
 *     edited section lapses it even without an agreement-version bump
 * CT D-B (legal gap G1): attestSeat REQUIRES paidThrough (YYYY-MM-DD, >= today UTC); expires_at = min(now + termDays,
 *   paidThrough end-of-day UTC); the binding limit + paidThrough are written to audit_events IN THE SAME REQUEST and
 *   reported - an audit write that fails refuses the attestation (no attested seat without its evidence).
 */
import { createHash } from 'crypto';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import { loadAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import { attestSeat, readMemberSubscriptionEligibility } from '../../services/salesNav/allowancePolicy';
import { resolveAllowanceActor, type ResolvedAllowanceActor } from '../../services/salesNav/allowanceActor';
import { seatAttestationText } from '../../services/salesNav/seatAttestationText';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const M1 = 'ACoAAAattestSect0001';
const NOW = new Date('2026-12-11T12:00:00Z');
const CONSENT = '11111111-1111-4111-8111-111111111111';
const SN_ID = 'provider-salesnav-linkedin_sales_navigator';
const SN_KEY = 'salesnav:linkedin_sales_navigator';
const ATTEST_HEADING = 'Seat attestation';
const ATTEST_BODY = 'I confirm the LinkedIn account named here is used by a member of our team who holds a paid Sales Navigator seat.';

const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-1', status: 'approved',
  publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'General', sections: [{ heading: 'S', body: 'General terms.' }], scopes: [] };
const sn = (over: Record<string, unknown> = {}) => ({
  agreementId: SN_ID, kind: 'provider', providerKey: SN_KEY, version: 'sn-2027-1', status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z',
  material: true, title: 'Sales Navigator agreement', scopes: ['page_transfer'],
  sections: [
    { heading: 'Transfer', body: 'Pages you choose are transferred into your tenant.' },
    { heading: 'Restriction', body: 'LinkedIn may restrict accounts.' },
    { heading: ATTEST_HEADING, body: ATTEST_BODY, role: 'seat_attestation' },
  ],
  ...over,
});
const cat = (s: Record<string, unknown>) => loadAgreementCatalogue(catalogueJson as never, [general, s] as never);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const EXPECTED_TEXT = `${ATTEST_HEADING}\n\n${ATTEST_BODY}`;
const EXPECTED_HASH = sha(EXPECTED_TEXT);
const EXPECTED_VERSION = `sn-2027-1.${EXPECTED_HASH.slice(0, 12)}`;

describe('the attestation text is the approved agreement\'s seat_attestation section', () => {
  it('approved, not a placeholder, with the section -> ok: text, sha256, version = <agreementVersion>.<12 hex>', () => {
    const t = seatAttestationText(cat(sn()));
    expect(t).toEqual({ status: 'ok', text: EXPECTED_TEXT, sha256: EXPECTED_HASH, version: EXPECTED_VERSION, agreementVersion: 'sn-2027-1' });
    expect(EXPECTED_VERSION).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);   // 060 consent_text_version CHECK
  });
  it('the REPOSITORY catalogue (SN agreement is a draft fixture) -> unavailable', () => {
    expect(seatAttestationText().status).toBe('unavailable');
  });
  it.each([
    ['a draft agreement', sn({ status: 'draft' }), 'agreement_not_approved'],
    ['a placeholder text (approved)', sn({ sections: [{ heading: 'Terms', body: 'Fees: [[OMNIVYRA-PLACEHOLDER]]' }, { heading: ATTEST_HEADING, body: ATTEST_BODY, role: 'seat_attestation' }] }), 'agreement_placeholder'],
    ['no seat_attestation section', sn({ sections: [{ heading: 'Transfer', body: 'Pages.' }] }), 'section_missing'],
    ['a version that cannot fit the 060 CHECK (uppercase)', sn({ version: 'SN-2027-1' }), 'version_unfit'],
    ['a version too long for 64 characters with the hash suffix', sn({ version: `v${'x'.repeat(60)}` }), 'version_unfit'],
  ])('%s -> unavailable (%s)', (_l, s, reason) => {
    expect(seatAttestationText(cat(s))).toEqual({ status: 'unavailable', reason });
  });
  it('an unreadable catalogue -> unavailable (catalogue_unreadable), never a text', () => {
    const throwing = new Proxy({}, { get() { throw new Error('down'); } });
    expect(seatAttestationText(throwing as never)).toEqual({ status: 'unavailable', reason: 'catalogue_unreadable' });
  });
  it('G N2: MOVING the role to another section changes the version (the agreement fingerprint does not see the role)', () => {
    const moved = sn({ sections: [
      { heading: 'Transfer', body: 'Pages you choose are transferred into your tenant.', role: 'seat_attestation' },
      { heading: 'Restriction', body: 'LinkedIn may restrict accounts.' },
      { heading: ATTEST_HEADING, body: ATTEST_BODY },
    ] });
    const a = cat(sn()).agreements.get(SN_ID)!;
    const b = cat(moved).agreements.get(SN_ID)!;
    expect(b.textSha256).toBe(a.textSha256);                            // the scenario: the agreement fingerprint is unchanged
    const ta = seatAttestationText(cat(sn())); const tb = seatAttestationText(cat(moved));
    expect(ta.status === 'ok' && tb.status === 'ok').toBe(true);
    expect((tb as { version: string }).version).not.toBe((ta as { version: string }).version);
    // and editing ONE character of the section body changes it too
    const edited = sn({ sections: [{ heading: 'Transfer', body: 'P.' }, { heading: ATTEST_HEADING, body: `${ATTEST_BODY} `, role: 'seat_attestation' }] });
    expect((seatAttestationText(cat(edited)) as { version: string }).version).not.toBe(EXPECTED_VERSION);
  });
});

async function actor(): Promise<ResolvedAllowanceActor> {
  const req = { method: 'POST', query: {}, body: {}, headers: {} } as never;
  const res: any = { status: () => res, json: () => res, setHeader: () => undefined };
  return resolveAllowanceActor(req, res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }) }) as Promise<ResolvedAllowanceActor>;
}
const decision = () => ({ allowed: true, state: 'current', providerKey: SN_KEY, agreementId: SN_ID, agreementVersion: 'sn-2027-1',
  acceptedVersion: 'sn-2027-1', consentRecordId: CONSENT, acceptedAt: '2026-12-10T00:00:00.000Z', graceEndsAt: null, missingScopes: [] });
async function env(opts: { catalogue?: unknown; auditFails?: boolean } = {}) {
  const db = fakeDb();
  const baseTable = db.table;
  const auditRows: Array<Record<string, unknown>> = [];
  const table = (t: string) => {
    if (t !== 'audit_events') return baseTable(t);
    const b: any = {
      insert: (row: Record<string, unknown>) => {
        if (opts.auditFails) return Promise.resolve({ data: null, error: { message: 'audit down' }, status: 500 });
        auditRows.push(row); return Promise.resolve({ data: null, error: null, status: 201 });
      },
    };
    return b;
  };
  const store = { table: table as never, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u' }, 'extension', M1, { table: baseTable, now: () => NOW });
  return { db, auditRows, deps: { ...store, decideAgreement: async () => decision(), catalogue: opts.catalogue ?? cat(sn()) } as any };
}
const ATTEST = (over: Record<string, unknown> = {}) => ({
  organizationId: ORG, memberId: M1, evidenceRef: 'CA-SEAT-1', consentTextVersion: EXPECTED_VERSION, consentTextHash: EXPECTED_HASH,
  termDays: 365, paidThrough: '2027-06-30', ...over,
});
const eligRow = (db: any) => db.t.salesnav_account_eligibility?.find((r: any) => r.member_id === M1);

describe('attestSeat: the section is the wording; paidThrough bounds the term; the evidence is recorded first', () => {
  it('the agreement text is unavailable (repository draft) -> ATTESTATION_TEXT_UNAVAILABLE, nothing written', async () => {
    const e = await env({ catalogue: loadAgreementCatalogue() });
    expect(await attestSeat(await actor(), ATTEST(), e.deps)).toEqual({ ok: false, error: 'ATTESTATION_TEXT_UNAVAILABLE' });
    expect(eligRow(e.db)).toBeUndefined();
    expect(e.auditRows).toEqual([]);
  });
  it('a version / hash that is not the CURRENT section -> CONSENT_TEXT_MISMATCH', async () => {
    const e = await env();
    expect(await attestSeat(await actor(), ATTEST({ consentTextVersion: 'sn-seat-attest-v1' }), e.deps)).toEqual({ ok: false, error: 'CONSENT_TEXT_MISMATCH' });
    expect(await attestSeat(await actor(), ATTEST({ consentTextHash: 'f'.repeat(64) }), e.deps)).toEqual({ ok: false, error: 'CONSENT_TEXT_MISMATCH' });
  });
  it.each([undefined, '', '2027-6-30', '30/06/2027', '2027-02-30', '2026-12-10'])('paidThrough %p (missing / malformed / not a date / before today) -> INVALID', async (paidThrough) => {
    const e = await env();
    expect(await attestSeat(await actor(), ATTEST({ paidThrough }), e.deps)).toEqual({ ok: false, error: 'INVALID' });
    expect(e.auditRows).toEqual([]);
  });
  it('paidThrough BEFORE the term ends -> expires at paidThrough end-of-day UTC; binding limit paid_through; recorded + reported', async () => {
    const e = await env();
    const r = await attestSeat(await actor(), ATTEST({ paidThrough: '2027-03-31', termDays: 365 }), e.deps);
    expect(r).toEqual({ ok: true, expiresAt: '2027-03-31T23:59:59.999Z', bindingLimit: 'paid_through', paidThrough: '2027-03-31' });
    expect(eligRow(e.db)).toMatchObject({ expires_at: '2027-03-31T23:59:59.999Z', consent_text_version: EXPECTED_VERSION, consent_text_hash: EXPECTED_HASH });
    expect(e.auditRows).toHaveLength(1);
    expect(e.auditRows[0]).toMatchObject({ company_id: ORG, actor_user_id: ADMIN_ID, actor_type: 'user', action: 'salesnav.seat_attestation.recorded',
      resource_type: 'salesnav_account_eligibility' });
    expect(e.auditRows[0].metadata).toMatchObject({ paid_through: '2027-03-31', binding_limit: 'paid_through', term_days: 365,
      expires_at: '2027-03-31T23:59:59.999Z', consent_text_version: EXPECTED_VERSION, agreement_version: 'sn-2027-1' });
  });
  it('paidThrough AFTER the term ends -> the term binds (now + termDays); binding limit term', async () => {
    const e = await env();
    const r = await attestSeat(await actor(), ATTEST({ paidThrough: '2028-12-31', termDays: 30 }), e.deps);
    expect(r).toEqual({ ok: true, expiresAt: '2027-01-10T12:00:00.000Z', bindingLimit: 'term', paidThrough: '2028-12-31' });
    expect(e.auditRows[0].metadata).toMatchObject({ binding_limit: 'term', paid_through: '2028-12-31' });
  });
  it('paidThrough TODAY is allowed (expires at today end-of-day)', async () => {
    const e = await env();
    expect(await attestSeat(await actor(), ATTEST({ paidThrough: '2026-12-11' }), e.deps))
      .toEqual({ ok: true, expiresAt: '2026-12-11T23:59:59.999Z', bindingLimit: 'paid_through', paidThrough: '2026-12-11' });
  });
  it('the audit write FAILS -> the attestation is REFUSED and NOTHING is attested (no seat without its evidence)', async () => {
    const e = await env({ auditFails: true });
    expect(await attestSeat(await actor(), ATTEST(), e.deps)).toEqual({ ok: false, error: 'EVIDENCE_NOT_RECORDED' });
    expect(eligRow(e.db)).toBeUndefined();
  });
});

describe('currency: an attestation counts only under the CURRENT section version', () => {
  async function attested() {
    const e = await env();
    expect((await attestSeat(await actor(), ATTEST(), e.deps)).ok).toBe(true);
    return e;
  }
  const port = (e: any, catalogue: unknown) => seatEvidenceSubscriptionPort({ table: e.db.table, now: () => NOW }, undefined,
    async () => decision() as never, catalogue as never);
  it('CONTROL: the same catalogue -> verified', async () => {
    const e = await attested();
    expect((await port(e, cat(sn())).readMemberSubscriptionEligibility(ORG, M1)).state).toBe('verified');
  });
  it('the role MOVED (same agreement version, same agreement fingerprint) -> the attestation LAPSES', async () => {
    const e = await attested();
    const moved = cat(sn({ sections: [
      { heading: 'Transfer', body: 'Pages you choose are transferred into your tenant.', role: 'seat_attestation' },
      { heading: 'Restriction', body: 'LinkedIn may restrict accounts.' },
      { heading: ATTEST_HEADING, body: ATTEST_BODY },
    ] }));
    const r = await port(e, moved).readMemberSubscriptionEligibility(ORG, M1);
    // the existing lapse word (the attestation no longer rests on the agreement's CURRENT words)
    expect(r).toMatchObject({ state: 'unverified', reason: 'attestation_agreement_lapsed' });
  });
  it('the section text unavailable now (agreement back to draft) -> not verified', async () => {
    const e = await attested();
    expect((await port(e, cat(sn({ status: 'draft' }))).readMemberSubscriptionEligibility(ORG, M1)).state).not.toBe('verified');
  });
  it('the read carries the stored consent_text_version', async () => {
    const e = await attested();
    expect(await readMemberSubscriptionEligibility(ORG, M1, { table: e.db.table, now: () => NOW })).toMatchObject({ consentTextVersion: EXPECTED_VERSION });
  });
});
