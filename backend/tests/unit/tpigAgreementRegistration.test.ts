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
