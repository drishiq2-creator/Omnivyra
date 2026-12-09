/**
 * Round 32 G delta-1 N1 / N3 - the RUNTIME placeholder sentinels (isPlaceholderAgreement).
 *
 * N1: the phrase sentinels NOT AGREEMENT TEXT and NOT COUNSEL-APPROVED match only in their UPPER-CASE sentinel form, so
 *     ordinary prose in lower or mixed case ("…are not agreement text…") never blocks a provider at runtime. The
 *     bracketed sentinels [DRAFT FIXTURE and [[OMNIVYRA-PLACEHOLDER]] match in any case.
 * N3: after NFKC every Unicode dash / hyphen (U+2010-2015, U+2212, U+FE63, U+FF0D) becomes "-", and common Cyrillic /
 *     Greek capital homoglyphs of Latin letters are folded, so a lookalike sentinel is still a sentinel.
 *     Known limit (secondary net): other lookalikes (e.g. mathematical alphanumerics beyond NFKC, rarer scripts) are not
 *     folded; the PRIMARY net is the registration check (tpigAgreementRegistration.test.ts) and human review.
 * Strings are built from code points so the source file stays ASCII.
 */
import { isPlaceholderAgreement, parseAgreement } from '../../services/tpig/agreementCatalogue';

const u = (...cps: number[]) => String.fromCodePoint(...cps);
const raw = (body: string, title = 'Synthetic agreement') => ({
  agreementId: 'synthetic', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', title, sections: [{ heading: 'Terms', body }],
});
const flagged = (body: string, title?: string) => isPlaceholderAgreement(parseAgreement(raw(body, title) as never));

describe('N1: prose is not a sentinel; the sentinels still are', () => {
  it.each([
    ['lower-case prose', 'Headings and the explanatory notes in italics are not agreement text and do not affect interpretation.'],
    ['mixed-case prose', 'Schedules marked Not Agreement Text are for information only.'],
    ['lower-case "not counsel-approved" statement', 'Marketing materials not counsel-approved by Omnivyra are not part of this agreement.'],
    ['title-case statement', 'Documents Not Counsel-Approved are excluded.'],
  ])('%s is NOT flagged', (_n, body) => {
    expect(flagged(body)).toBe(false);
  });

  it.each([
    ['NOT AGREEMENT TEXT (sentinel form)', '[DRAFT - NOT AGREEMENT TEXT]'],
    ['NOT COUNSEL-APPROVED (header form)', 'DRAFT, NOT COUNSEL-APPROVED'],
    ['[DRAFT FIXTURE in lower case', '[draft fixture] text'],
    ['[[OMNIVYRA-PLACEHOLDER]] in lower case', 'fees: [[omnivyra-placeholder]]'],
  ])('CONTROL: %s IS flagged', (_n, body) => {
    expect(flagged(body)).toBe(true);
  });

  it("the repository's draft fixtures are still flagged", () => {
    expect(flagged('[DRAFT FIXTURE - NOT AGREEMENT TEXT - PENDING COUNSEL] This placeholder exists. It states no terms.')).toBe(true);
  });
});

describe('N3: lookalike dashes and letters inside a sentinel', () => {
  const DASHES = [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe63, 0xff0d];
  it.each(DASHES.map((cp) => [cp.toString(16)]))('U+%s inside [DRAFT-FIXTURE] and NOT COUNSEL-APPROVED is flagged', (hex) => {
    const d = u(parseInt(hex, 16));
    expect(flagged(`[DRAFT${d}FIXTURE] text`)).toBe(true);
    expect(flagged(`NOT COUNSEL${d}APPROVED`)).toBe(true);
    expect(flagged(`[[OMNIVYRA${d}PLACEHOLDER]]`)).toBe(true);
  });

  it.each([
    ['Cyrillic A in AGREEMENT', `NOT ${u(0x0410)}GREEMENT TEXT`],
    ['Cyrillic E and O', `NOT AGR${u(0x0415)}EMENT T${u(0x0415)}XT`],
    ['Cyrillic O, P and C in COUNSEL-APPROVED', `N${u(0x041e)}T ${u(0x0421)}OUNSEL-A${u(0x0420)}PROVED`],
    ['Greek capitals in DRAFT FIXTURE', `[DR${u(0x0391)}FT FIX${u(0x03a4)}URE]`],
    ['Cyrillic in the placeholder sentinel', `[[OMNIVYR${u(0x0410)}-PL${u(0x0410)}${u(0x0421)}EHOLDER]]`],
  ])('%s is flagged (homoglyph folded)', (_n, body) => {
    expect(flagged(body)).toBe(true);
  });

  it('CONTROL: real Cyrillic prose is not flagged (folding is only used for sentinel matching)', () => {
    expect(flagged(`${u(0x0414, 0x043e, 0x0433, 0x043e, 0x0432, 0x043e, 0x0440)} - terms in Russian.`)).toBe(false);
  });
});
