/**
 * P1b (CT decision D2=(a), 2026-12-11; for SN-82's P2): an agreement section may carry `role: 'seat_attestation'` so the
 * SN seat attestation is served from the SN agreement's section by ROLE, never by index. Rules: at most one section per
 * role; only on kind 'provider'; an unknown role is refused; absent = an ordinary section. The role is NOT part of the
 * accepted text (renderAgreementText = heading + body), so textSha256 is unchanged by adding it.
 */
import {
  AGREEMENT_SECTION_ROLES, AGREEMENT_SOURCES, agreementSectionByRole, loadAgreementCatalogue, parseAgreement,
} from '../../services/tpig/agreementCatalogue';

const provider = (sections: unknown[], over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator',
  version: 'v1', status: 'approved', publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'Synthetic SN',
  sections, scopes: [], ...over,
});
const S1 = { heading: '1. Scope', body: 'Synthetic scope.' };
const S3 = { heading: '3. Seat attestation', body: 'I attest that each linked member holds their own seat.' };

describe('section role: seat_attestation', () => {
  it('the only role is seat_attestation', () => {
    expect([...AGREEMENT_SECTION_ROLES]).toEqual(['seat_attestation']);
  });
  it('a provider agreement exposes its role section; absent -> null', () => {
    const a = parseAgreement(provider([S1, { ...S3, role: 'seat_attestation' }]) as never);
    expect(agreementSectionByRole(a, 'seat_attestation')).toEqual({ ...S3, role: 'seat_attestation' });
    expect(agreementSectionByRole(parseAgreement(provider([S1, S3]) as never), 'seat_attestation')).toBeNull();
  });
  it('an absent role is an ordinary section (no role key appears)', () => {
    const a = parseAgreement(provider([S1, S3]) as never);
    expect(a.sections.every((s) => !('role' in s))).toBe(true);
  });
  it('REFUSED: an unknown role value (incl. empty / non-string / wrong case)', () => {
    for (const role of ['seat', '', 7, null, 'SEAT_ATTESTATION']) {
      expect(() => parseAgreement(provider([S1, { ...S3, role }]) as never)).toThrow(/role/);
    }
  });
  it('REFUSED: two sections with the same role', () => {
    expect(() => parseAgreement(provider([{ ...S1, role: 'seat_attestation' }, { ...S3, role: 'seat_attestation' }]) as never)).toThrow(/more than one/);
  });
  it('REFUSED: a role on the general agreement', () => {
    expect(() => parseAgreement(provider([{ ...S3, role: 'seat_attestation' }], { agreementId: 'tpig-general', kind: 'general', providerKey: null }) as never)).toThrow(/provider/);
  });
  it('the role is NOT in the accepted text: adding it leaves text and textSha256 unchanged', () => {
    const plain = parseAgreement(provider([S1, S3]) as never);
    const marked = parseAgreement(provider([S1, { ...S3, role: 'seat_attestation' }]) as never);
    expect([marked.text, marked.textSha256]).toEqual([plain.text, plain.textSha256]);
  });
  it('every repository agreement (none carries a role today) loads unchanged', () => {
    const c = loadAgreementCatalogue();
    expect(c.agreements.size).toBe(AGREEMENT_SOURCES.length);
    for (const src of AGREEMENT_SOURCES) {
      const a = c.agreements.get(src.agreementId)!;
      expect(a.sections.map((s) => ({ heading: s.heading, body: s.body }))).toEqual(src.sections.map((s) => ({ heading: s.heading, body: s.body })));
      expect(agreementSectionByRole(a, 'seat_attestation')).toBeNull();
    }
  });
});
