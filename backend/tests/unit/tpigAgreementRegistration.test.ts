/**
 * Round 32 F1(b) - REGISTRATION check for TPIG agreement texts (runs in CI on every change).
 *
 * The runtime placeholder rule (isPlaceholderAgreement) only recognises explicit sentinels, so ordinary legal words
 * ("placeholder records", a defined term "TBD") never block a provider for every tenant. The broader draft words are
 * caught HERE instead, at registration, where a human fixes the file before it ships: an APPROVED entry in
 * AGREEMENT_SOURCES must contain no sentinel, no draft word (TODO, TBD, PLACEHOLDER, PENDING COUNSEL, LOREM IPSUM)
 * and no unresolved "[...]" choice. A false positive here is resolved by a human (reword or justify), never by a tenant
 * outage.
 */
import { AGREEMENT_SOURCES, registrationDraftFindings } from '../../services/tpig/agreementCatalogue';

const approved = (body: string, title = 'Synthetic agreement') => ({
  agreementId: 'synthetic', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', title, sections: [{ heading: 'Terms', body }],
});

describe('every APPROVED registered agreement text is free of draft markers', () => {
  it('AGREEMENT_SOURCES: no approved entry has a finding', () => {
    const bad = AGREEMENT_SOURCES
      .filter((s) => s.status === 'approved')
      .map((s) => ({ id: s.agreementId, findings: registrationDraftFindings(s) }))
      .filter((x) => x.findings.length > 0);
    expect(bad).toEqual([]);
  });

  it.each([
    ['TODO', 'TODO: write the fees clause.'],
    ['lowercase todo', 'todo: fill in'],
    ['TBD', 'Fees are TBD.'],
    ['PLACEHOLDER', 'PLACEHOLDER text to be replaced.'],
    ['PENDING COUNSEL', 'Wording pending counsel.'],
    ['LOREM IPSUM', 'Lorem ipsum dolor sit amet.'],
    ['unresolved [..] choice', 'Retention: [for X months].'],
    ['sentinel', 'Fees: [[OMNIVYRA-PLACEHOLDER]]'],
    ['draft header', 'DRAFT, NOT COUNSEL-APPROVED'],
    ['draft fixture', '[DRAFT FIXTURE] text'],
  ])('CONTROL: an approved text with %s is reported', (_n, body) => {
    expect(registrationDraftFindings(approved(body)).length).toBeGreaterThan(0);
  });

  it('a finding names what it found', () => {
    expect(registrationDraftFindings(approved('Fees are TBD. Retention: [for X months].'))).toEqual(
      expect.arrayContaining([expect.stringMatching(/TBD/), expect.stringMatching(/\[for X months\]/)]),
    );
  });

  it('a clean approved text has no finding', () => {
    expect(registrationDraftFindings(approved('Customer may use the integration for its own sales purposes.'))).toEqual([]);
  });

  it('a DRAFT entry is not checked (drafts are refused at runtime anyway)', () => {
    expect(registrationDraftFindings({ ...approved('TODO'), status: 'draft' })).toEqual([]);
  });
});

// N5 (owner 2026-12-04: resolved within engineering). A bracket group is an unresolved choice UNLESS it is a recognised
// legal citation: a neutral citation [YYYY] COURT N or a law-report citation [YYYY] (vol) REPORTER page. Statute and
// section references are written without brackets and never reach this rule.
describe('N5: legal citations are not unresolved choices; placeholders still are', () => {
  it.each([
    ['UK neutral citation', 'See Uber BV v Aslam [2021] UKSC 5 for the test.'],
    ['Court of Appeal neutral citation', 'As held in [2020] EWCA Civ 123, the clause applies.'],
    ['High Court with division', 'Applied in [2018] EWHC 1234 (Ch).'],
    ['law report with volume', 'Reported at [2019] 1 WLR 100.'],
    ['law report, two-word reporter', 'Reported at [2004] 2 All ER 1.'],
    ['law report without volume', 'See [1932] AC 562.'],
    ['two citations in one sentence', 'Compare [2019] UKSC 5 with [2017] 1 WLR 200.'],
    ['statute and section, no brackets', 'As required by section 13 of the Data Protection Act 2018 and Article 28 UK GDPR.'],
  ])('%s: no finding', (_n, body) => {
    expect(registrationDraftFindings(approved(body))).toEqual([]);
  });

  it.each([
    ['[DRAFT ...]', 'Fees: [DRAFT - to be agreed].'],
    ['[[...]] sentinel', 'Fees: [[OMNIVYRA-PLACEHOLDER]].'],
    ['[TBD]', 'Term: [TBD].'],
    ['[INSERT ...]', 'Governing law: [INSERT JURISDICTION].'],
    ['[PLACEHOLDER ...]', 'Liability: [PLACEHOLDER cap].'],
    ['[XX]', 'Retention: [XX] months.'],
    ['[Company Name]', 'This agreement is between Omnivyra and [Company Name].'],
    ['a year alone followed by prose', 'Effective from [2026] for all customers.'],
    ['a year with lower-case words after it', 'See [2019] the earlier version.'],
    ['a year followed by lower-case words and a number', 'Effective [2026] clause 5 applies.'],
    ['placeholder word inside a citation-like group', 'See [2019 TBD] UKSC 5.'],
    ['a citation-shaped group with letters', 'See [20XX] UKSC 5.'],
  ])('%s: still reported', (_n, body) => {
    expect(registrationDraftFindings(approved(body)).some((f) => /unresolved choice|draft marker/.test(f))).toBe(true);
  });

  it('CONTROL: the same sentence reports the placeholder and NOT the citation next to it', () => {
    const f = registrationDraftFindings(approved('Under [2021] UKSC 5 the fee is [XX].'));
    expect(f).toEqual(['unresolved choice [XX]']);
  });
});
