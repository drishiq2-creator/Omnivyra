/**
 * @jest-environment jsdom
 *
 * CSV import AI mapping experience (owner brief 2026-12-07) - the ONE review table, rendered.
 *
 *   - GREEN / AMBER / RED / governance / no-match rows, each with a % (or none) AND a text label;
 *   - GREEN applied without a mandatory confirm; AMBER blocks until confirmed or corrected; RED needs a decision;
 *   - (b) a governance (opt-out) row is never auto-accepted, even at 100% from an approved template, and offers
 *     no Ignore; Continue waits for an explicit confirmation of meaning / scope / values;
 *   - (c) a template-applied state, and a changed layout (schema drift) forcing re-review;
 *   - summary counts + filters.
 *
 * With CSV_EVIDENCE_DIR set, each scenario's rendered DOM is written there (rendered-interface evidence; the
 * screenshots are produced from these files by a separate, network-blocked harness).
 */

import React from 'react';
import fs from 'fs';
import path from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const requestMappingProposal = jest.fn();
const approveMappingProfile = jest.fn();
const submitChunks = jest.fn();
const getImportAvailability = jest.fn();

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn() }));
jest.mock('@/components/prospects/import/importClient', () => {
  class ImportApiError extends Error {
    constructor(message: string, readonly code: string | null, readonly status: number) { super(message); }
    get isGateClosed() { return this.code === 'LEAD_INGESTION_DISABLED' || this.code === 'PROSPECT_IMPORT_DISABLED'; }
    get isProfileStoreUnavailable() { return this.code === 'MAPPING_PROFILE_STORE_UNAVAILABLE'; }
  }
  return {
    ImportApiError,
    requestMappingProposal: (...a: unknown[]) => requestMappingProposal(...a),
    approveMappingProfile: (...a: unknown[]) => approveMappingProfile(...a),
    getImportAvailability: (...a: unknown[]) => getImportAvailability(...a),
    newRunId: () => 'run-test',
    mappingApprovalKey: () => 'key',
  };
});
jest.mock('@/lib/prospects/import/submitChunks', () => {
  const actual = jest.requireActual('@/lib/prospects/import/submitChunks');
  return { ...actual, submitChunks: (...a: unknown[]) => submitChunks(...a) };
});
jest.mock('@/components/lead-intelligence/leadIntelligenceClient', () => ({ invalidateLeadIntelligenceReads: jest.fn() }));
jest.mock('swr', () => ({ useSWRConfig: () => ({ mutate: jest.fn() }) }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement('a', { href }, children),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ImportWizard = require('../../../components/prospects/import/ImportWizard').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ImportApiError } = require('@/components/prospects/import/importClient');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { IGNORE_VALUE } = require('../../../components/prospects/import/MappingRow');

const COMPANY = '00000000-0000-4000-8000-0000000000aa';
const NL = String.fromCharCode(10);
const EVIDENCE_DIR = process.env.CSV_EVIDENCE_DIR ?? '';

function snapshot(name: string) {
  if (!EVIDENCE_DIR) return;
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  // A <select>'s current value is a DOM property, not markup: mark it so the static page shows what jsdom shows.
  document.querySelectorAll('select').forEach((sel) => {
    sel.querySelectorAll('option').forEach((o) => {
      if (o.value === (sel as HTMLSelectElement).value) o.setAttribute('selected', '');
      else o.removeAttribute('selected');
    });
  });
  document.querySelectorAll('input[type="checkbox"]').forEach((c) => {
    if ((c as HTMLInputElement).checked) c.setAttribute('checked', ''); else c.removeAttribute('checked');
  });
  fs.writeFileSync(path.join(EVIDENCE_DIR, `${name}.html`), document.body.innerHTML);
}

const target = (key: string, label: string, entity: 'contact' | 'company', dataType: string) => ({
  key, entity, label, description: `${label} description`, dataType, submittable: true,
});
const ALLOWED = [
  target('email', 'Email address', 'contact', 'email'),
  target('fullName', 'Full name', 'contact', 'text'),
  target('jobTitle', 'Job title', 'contact', 'text'),
  target('companyName', 'Company name', 'company', 'text'),
  target('companyDomain', 'Company website', 'company', 'domain'),
  target('optOut', 'Opted out (all channels)', 'contact', 'text'),
  target('emailOptOut', 'Opted out of email', 'contact', 'text'),
  target('phoneOptOut', 'Opted out of calls', 'contact', 'text'),
  target('consentWithdrawn', 'Consent withdrawn', 'contact', 'text'),
];

const cand = (key: string, evidence: string[], transformation = 'trim', entity: 'contact' | 'company' = 'contact') => ({
  target: key, entity, score: 0.5, evidence, dataTypeCompatibility: 'compatible', transformation,
});
const row = (sourceField: string, over: Record<string, unknown>) => ({
  sourceField, status: 'review_required', candidate: null, alternatives: [], ambiguity: null, reasoning: 'r',
  requiresTenantApproval: true, provenance: 'deterministic', validation: null, model: null, ...over,
});

/** GREEN: exact name + conforming values, auto-applied by the engine. */
const green = row('Job Title', {
  status: 'high_confidence_suggestion', requiresTenantApproval: false,
  candidate: cand('jobTitle', ['exact_synonym', 'samples_conform', 'model_vote']),
  model: { selfReportedConfidence: 0.97, reasoning: null },
});
/** AMBER: an identity field the engine always asks about (escalation caps at 89). */
const amber = row('Email', {
  candidate: cand('email', ['exact_synonym', 'samples_conform'], 'lowercase_email'),
  ambiguity: { reason: 'identity_critical', question: '"Email" would be used to decide who this record IS. Please confirm it is Email address.', options: [] },
});
/** RED: a weak partial match, with alternatives. */
const red = row('Org', {
  candidate: cand('companyName', ['token_overlap:0.40', 'model_vote'], 'trim', 'company'),
  alternatives: [cand('companyDomain', ['token_overlap:0.30'], 'url_to_domain', 'company')],
  model: { selfReportedConfidence: 0.99, reasoning: null },
  ambiguity: { reason: 'polysemous_header', question: 'Is "Org" the Company name?', options: [] },
});
/** Governance: an opt-out heading the engine proposes as a restriction. */
const governance = row('Unsubscribe', {
  candidate: cand('optOut', ['exact_synonym', 'samples_conform']),
  ambiguity: { reason: 'contact_restriction', question: '"Unsubscribe" would record that people must not be contacted.', options: [] },
});
/** No match. */
const none = row('Notes', { status: 'unmapped', requiresTenantApproval: false });

const FILE = [
  'Job Title,Email,Org,Unsubscribe,Notes',
  'CTO,ada@example.com,Acme,yes,met at expo',
  'CFO,grace@navy.mil,Navy,no,call back',
].join(NL);

const proposalFor = (proposals: unknown[], profile: unknown = null) => ({
  version: 'pi-ldb.mapping.1', sourceSchemaFingerprint: 'a'.repeat(64), proposals, requiresReview: true,
  profile, profileRead: profile ? 'loaded' : 'none', degraded: [], allowedTargets: ALLOWED, aiAssisted: true,
});

async function upload(name: string, text: string, proposal: unknown) {
  requestMappingProposal.mockResolvedValueOnce(proposal);
  render(<ImportWizard companyId={COMPANY} companyName="Acme Holdings" />);
  await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [{ name, size: text.length, type: 'text/csv', text: async () => text } as unknown as File] } });
  });
  await waitFor(() => expect(screen.getByTestId('mapping-review')).toBeInTheDocument());
}

const rowEl = (col: string) => screen.getByTestId(`mapping-row-${col}`);
const continueButton = () => screen.getByRole('button', { name: /^Continue$/ });
const destination = (col: string) => screen.getByLabelText(`Destination for ${col}`) as HTMLSelectElement;

beforeEach(() => {
  jest.clearAllMocks();
  getImportAvailability.mockResolvedValue({ state: 'allowed' });
  approveMappingProfile.mockRejectedValue(new ImportApiError('n/a', 'MAPPING_PROFILE_STORE_UNAVAILABLE', 501));
  submitChunks.mockImplementation(async (args: { records: unknown[] }) => ({
    outcomes: args.records.map((_, i) => ({ externalId: `csv:${i}`, ok: true, prospectId: `p-${i}`, suppressionsRecorded: i === 0 ? 1 : 0 })),
    succeeded: args.records.length, failed: 0, recordsSent: args.records.length, transportError: null, unknownCount: 0, aborted: false,
  }));
});

describe('the review table: bands with numbers AND text labels', () => {
  it('GREEN / AMBER / RED / governance / no match, with counts and filters', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    snapshot('01-mapping-bands-initial');

    expect(rowEl('Job Title')).toHaveAttribute('data-band', 'green');
    expect(within(rowEl('Job Title')).getByTestId('confidence-Job Title')).toHaveTextContent('100%');
    expect(within(rowEl('Job Title')).getByTestId('band-Job Title')).toHaveTextContent('High confidence');
    expect(rowEl('Job Title')).toHaveAttribute('data-needs-action', 'false');
    expect(destination('Job Title').value).toBe('jobTitle');

    expect(rowEl('Email')).toHaveAttribute('data-band', 'amber');
    expect(within(rowEl('Email')).getByTestId('confidence-Email')).toHaveTextContent('89%');
    expect(within(rowEl('Email')).getByTestId('band-Email')).toHaveTextContent('Check this suggestion');
    expect(destination('Email').value).toBe('email'); // pre-selected
    expect(rowEl('Email')).toHaveAttribute('data-needs-action', 'true');

    expect(rowEl('Org')).toHaveAttribute('data-band', 'red');
    expect(within(rowEl('Org')).getByTestId('band-Org')).toHaveTextContent('Needs a decision');
    expect(destination('Org').value).toBe(IGNORE_VALUE); // unresolved: nothing selected
    expect(within(rowEl('Org')).getByTestId('alternatives-Org')).toHaveTextContent('Use Company name');

    expect(rowEl('Unsubscribe')).toHaveAttribute('data-governance', 'true');
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
    expect(within(rowEl('Unsubscribe')).getByText('Opt-out: confirm meaning')).toBeInTheDocument();

    expect(rowEl('Notes')).toHaveAttribute('data-band', 'none');
    expect(within(rowEl('Notes')).getByTestId('confidence-Notes')).toHaveTextContent('—');

    expect(screen.getByTestId('mapping-category-counts')).toHaveTextContent(
      '5 columns: 1 automatically mapped · 0 user confirmed · 2 review required · 1 unresolved · 1 not mapped · 1 governance-sensitive',
    );
    expect(continueButton()).toBeDisabled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Review required \(2\)$/ })); });
    expect(screen.queryByTestId('mapping-row-Job Title')).not.toBeInTheDocument();
    expect(screen.getByTestId('mapping-row-Email')).toBeInTheDocument();
    expect(screen.getByTestId('mapping-row-Unsubscribe')).toBeInTheDocument();
    snapshot('02-mapping-filter-review-required');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^All \(5\)$/ })); });
  });

  it('resolving: confirm AMBER, decide RED, confirm the governance meaning -> Continue', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('button', { name: 'Use Company name' })); });
    expect(continueButton()).toBeDisabled(); // governance still open
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    await waitFor(() => expect(continueButton()).toBeEnabled());
    expect(within(screen.getByTestId('import-file-summary')).getByTestId('summary-unresolved')).toHaveTextContent('No columns need a decision');
    snapshot('03-mapping-all-resolved');

    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    snapshot('04-confirm-step');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(screen.getByText(/Import complete/i)).toBeInTheDocument());
    expect(screen.getByTestId('results-overlaps')).toHaveTextContent('1 with a do-not-contact restriction recorded or kept');
    snapshot('05-results-step');
    const sent = submitChunks.mock.calls[0][0].records;
    expect(sent[0]).toMatchObject({ jobTitle: 'CTO', email: 'ada@example.com', companyName: 'Acme', optOut: 'yes' });
  });

  it('(b) RED-FIRST: the governance row is NOT auto-accepted - nothing but its own confirmation unblocks it', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('button', { name: 'Use Company name' })); });
    // The restriction is pre-selected, the guard is satisfied, and still Continue waits.
    expect(destination('Unsubscribe').value).toBe('optOut');
    expect(screen.queryByTestId('opt-out-blocks')).not.toBeInTheDocument();
    expect(continueButton()).toBeDisabled();
    // No Ignore that could discard the restriction.
    expect([...destination('Unsubscribe').options].some((o) => o.value === IGNORE_VALUE && !o.disabled)).toBe(false);
    // Re-selecting the same destination is not a confirmation of meaning.
    await act(async () => { fireEvent.change(destination('Unsubscribe'), { target: { value: 'emailOptOut' } }); });
    await act(async () => { fireEvent.change(destination('Unsubscribe'), { target: { value: 'optOut' } }); });
    expect(continueButton()).toBeDisabled();
    // A confirmation for one restriction does not carry to another.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    await waitFor(() => expect(continueButton()).toBeEnabled());
    await act(async () => { fireEvent.change(destination('Unsubscribe'), { target: { value: 'emailOptOut' } }); });
    expect(continueButton()).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })).not.toBeChecked();
  });
});

describe('§6 stale confirmation: ONE authoritative mapping + confirmation state', () => {
  const company = row('Company', {
    candidate: cand('companyName', ['exact_synonym', 'samples_conform'], 'trim', 'company'),
    ambiguity: { reason: 'entity_ambiguous', question: '"Company" could be the employer or your own reference.', options: [] },
  });
  const OWNER_FILE = ['Email,Company,Unsubscribe', 'ada@example.com,Acme,yes', 'grace@navy.mil,Navy,no'].join(NL);
  const unresolved = () => within(screen.getByTestId('import-file-summary')).getByTestId('summary-unresolved');

  it('RED-FIRST (owner 3 -> 1): confirmed rows say "User confirmed", lose every stale prompt and control, keep the AI confidence', async () => {
    await upload('owner-uat.csv', OWNER_FILE, proposalFor([amber, company, governance]));
    expect(unresolved()).toHaveTextContent('3 columns need a decision');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Company' })); });
    expect(unresolved()).toHaveTextContent('1 column needs a decision');
    snapshot('09-owner-3-to-1-confirmed');

    for (const col of ['Email', 'Company']) {
      const r = rowEl(col);
      expect(r).toHaveAttribute('data-needs-action', 'false');
      expect(within(r).getByTestId(`decision-${col}`)).toHaveTextContent('User confirmed');
      // no stale prompt, no second control
      expect(within(r).queryByText(/Needs (a|your) decision|Confirmation required|Check this suggestion/)).not.toBeInTheDocument();
      expect(within(r).queryByRole('button', { name: new RegExp(`^Confirm ${col}$`) })).not.toBeInTheDocument();
      // ...including the engine's original question in the explanation (it was answered)
      expect(within(r).getByTestId(`explanation-${col}`)).not.toHaveTextContent(/Please confirm|could be the employer|Below high confidence/);
      // the original AI confidence is kept, separately
      expect(within(r).getByTestId(`confidence-${col}`)).toHaveTextContent('Original confidence: 89%');
    }
    expect(screen.getByTestId('mapping-category-counts')).toHaveTextContent('2 user confirmed');
    // the one left is the governance row, still asking
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
  });

  it('D-1 G N-1: a cached AI answer (model reasoning null) renders exactly like a fresh one (reasoning text) - same band, %, AI label', async () => {
    const fresh = { ...green, model: { selfReportedConfidence: 0.97, reasoning: 'The heading names a job title.' } };
    const cached = { ...green, model: { selfReportedConfidence: 0.97, reasoning: null } };
    expect(cached.model.reasoning).toBeNull(); // the scenario: a hit's echo carries no reasoning
    const view = async (p: unknown) => {
      await upload('leads.csv', FILE, proposalFor([p, amber]));
      const r = rowEl('Job Title');
      const out = { confidence: within(r).getByTestId('confidence-Job Title').textContent, needs: r.getAttribute('data-needs-action') };
      await act(async () => { fireEvent.change(destination('Job Title'), { target: { value: 'fullName' } }); });
      const decision = within(rowEl('Job Title')).getByTestId('decision-Job Title').textContent;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('@testing-library/react').cleanup();
      return { ...out, decision };
    };
    const a = await view(fresh);
    const b = await view(cached);
    expect(a.decision).toContain('changed from the AI suggestion'); // CONTROL: the fresh answer is labelled AI
    expect(b).toEqual(a);
  });

  it('CONTROL: changing a row the AI DID vote for says "changed from the AI suggestion"', async () => {
    await upload('leads.csv', FILE, proposalFor([green, amber, red, governance, none]));
    expect(green.candidate.evidence).toContain('model_vote'); // the scenario exists: a real model vote
    await act(async () => { fireEvent.change(destination('Job Title'), { target: { value: 'fullName' } }); });
    expect(within(rowEl('Job Title')).getByTestId('decision-Job Title')).toHaveTextContent('changed from the AI suggestion');
  });

  it('a later change is the user\'s new decision; a governance change asks again; nothing is confirmed twice', async () => {
    await upload('owner-uat.csv', OWNER_FILE, proposalFor([amber, company, governance]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Company' })); });
    await act(async () => { fireEvent.change(destination('Company'), { target: { value: 'companyDomain' } }); });
    expect(within(rowEl('Company')).getByTestId('decision-Company')).toHaveTextContent('User confirmed');
    // Owner brief §4: this suggestion had NO model vote (exact_synonym + samples_conform), so it is never called AI.
    expect(within(rowEl('Company')).getByTestId('decision-Company')).toHaveTextContent('changed from the suggestion');
    expect(within(rowEl('Company')).getByTestId('decision-Company')).not.toHaveTextContent(/AI/);

    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    expect(within(rowEl('Unsubscribe')).getByTestId('decision-Unsubscribe')).toHaveTextContent('User confirmed');
    await act(async () => { fireEvent.change(destination('Unsubscribe'), { target: { value: 'emailOptOut' } }); });
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
    expect(within(rowEl('Unsubscribe')).queryByTestId('decision-Unsubscribe')).not.toBeInTheDocument();
  });

  it('filters: automatically mapped / user confirmed / review required / unresolved / governance-sensitive', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    const counts = screen.getByTestId('mapping-category-counts');
    expect(counts).toHaveTextContent('1 automatically mapped');
    expect(counts).toHaveTextContent('1 user confirmed');
    expect(counts).toHaveTextContent('1 review required');
    expect(counts).toHaveTextContent('1 unresolved');
    expect(counts).toHaveTextContent('1 governance-sensitive');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Governance-sensitive \(1\)$/ })); });
    expect(screen.getByTestId('mapping-row-Unsubscribe')).toBeInTheDocument();
    expect(screen.queryByTestId('mapping-row-Email')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^User confirmed \(1\)$/ })); });
    expect(screen.getByTestId('mapping-row-Email')).toBeInTheDocument();
  });
});

describe('(b)/(c) templates', () => {
  const applied = { profileId: 'prof-1', version: 3, state: 'applied', addedHeaders: [], removedHeaders: [] };
  const fromTemplate = (r: ReturnType<typeof row>, ev: string[]) => ({
    ...r, status: 'approved_profile_match', ambiguity: null, requiresTenantApproval: false, provenance: 'approved_profile',
    candidate: { ...(r.candidate as object), evidence: [...ev, 'approved_profile'] },
  });

  it('an applied template: ordinary columns GREEN from the template; the opt-out column at 100% STILL needs confirmation', async () => {
    const t = proposalFor([
      fromTemplate(green, ['exact_synonym', 'samples_conform']),
      fromTemplate(row('Email', { candidate: cand('email', [], 'lowercase_email') }), ['exact_synonym', 'samples_conform']),
      fromTemplate(row('Org', { candidate: cand('companyName', [], 'trim', 'company') }), ['samples_conform']),
      fromTemplate(governance, ['exact_synonym', 'samples_conform']),
      none,
    ], applied);
    await upload('template-layout.csv', FILE, t);
    snapshot('06-template-applied');
    expect(within(rowEl('Job Title')).getByTestId('template-Job Title')).toHaveTextContent('From your approved template');
    expect(rowEl('Job Title')).toHaveAttribute('data-band', 'green');
    expect(within(rowEl('Unsubscribe')).getByTestId('confidence-Unsubscribe')).toHaveTextContent('100%');
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
    // a template entry with no column-name evidence is reviewed, not silently applied
    expect(rowEl('Org')).toHaveAttribute('data-band', 'amber');
    expect(continueButton()).toBeDisabled();
  });

  it('a CHANGED layout (schema drift) forces re-review of every template column', async () => {
    const drifted = { ...applied, state: 'drifted', addedHeaders: ['Notes'], removedHeaders: ['Phone'] };
    const driftQ = (h: string) => ({ reason: 'schema_drift', question: `This file's columns differ from the ones you approved before. Is "${h}" still the same?`, options: [] });
    await upload('changed-layout.csv', FILE, proposalFor([
      { ...green, status: 'review_required', ambiguity: driftQ('Job Title') },
      amber, red, governance, none,
    ], drifted));
    snapshot('07-template-changed-layout');
    expect(rowEl('Job Title')).toHaveAttribute('data-band', 'amber');
    expect(rowEl('Job Title')).toHaveAttribute('data-needs-action', 'true');
    expect(screen.getByText(/was not applied because this/)).toBeInTheDocument();
  });
});

describe('Change file is on the summary', () => {
  it('resets back to the file picker', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    await act(async () => { fireEvent.click(within(screen.getByTestId('import-file-summary')).getByRole('button', { name: 'Change file' })); });
    expect(screen.queryByTestId('mapping-review')).not.toBeInTheDocument();
    snapshot('08-after-change-file');
  });
});

describe('§4 AI status is reported honestly', () => {
  it('AI unavailable: says so, and no row claims an AI suggestion', async () => {
    const noAi = { ...proposalFor([{ ...green, model: null, candidate: cand('jobTitle', ['exact_synonym', 'samples_conform']) }, none]), aiAssisted: false };
    await upload('no-ai.csv', ['Job Title,Notes', 'CTO,x'].join(NL), noAi);
    snapshot('10-ai-unavailable');
    expect(screen.getByTestId('mapping-source-note')).toHaveTextContent('AI assistance was not available for this file');
    expect(screen.getByTestId('mapping-source-note')).toHaveTextContent('nothing here is AI-assisted');
    expect(screen.getByText('Mapped from column names only')).toBeInTheDocument();
    expect(screen.queryByText(/AI suggested it/)).not.toBeInTheDocument();
    expect(screen.queryByText('AI-assisted mapping')).not.toBeInTheDocument();
  });

  it('CONTROL: AI assisted -> the AI badge and wording, and the row says the AI suggested it', async () => {
    await upload('mixed-bands.csv', FILE, proposalFor([green, amber, red, governance, none]));
    expect(screen.getByTestId('mapping-source-note')).toHaveTextContent('AI suggested destinations where it could; only rows marked "AI suggested it" include its suggestion');
    expect(screen.getByText('AI-assisted mapping')).toBeInTheDocument();
    expect(within(rowEl('Job Title')).getByTestId('explanation-Job Title')).toHaveTextContent('AI suggested it');
  });
});

describe('§10 results distinguish overlapping categories', () => {
  it('matched existing prospects, possible duplicates and do-not-contact are "of the imported", never "unimportable"', async () => {
    submitChunks.mockImplementation(async (args: { records: unknown[] }) => ({
      outcomes: [
        { externalId: 'csv:0', ok: true, prospectId: 'p-0', prospectOutcome: 'matched', suppressionsPreserved: 1, duplicatesParked: 1 },
        { externalId: 'csv:1', ok: true, prospectId: 'p-1', prospectOutcome: 'created' },
      ].slice(0, args.records.length),
      succeeded: 2, failed: 0, recordsSent: 2, transportError: null, unknownCount: 0, aborted: false,
    }));
    const file = ['Job Title,Email', 'CTO,ada@example.com', 'CFO,grace@navy.mil'].join(NL);
    await upload('overlaps.csv', file, proposalFor([green, amber]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    await act(async () => { fireEvent.click(continueButton()); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(screen.getByTestId('results-overlaps')).toBeInTheDocument());
    expect(screen.getByTestId('results-overlaps')).toHaveTextContent(
      'Of the 2 imported: 1 matched existing prospects · 1 with possible duplicates parked for review · 1 with a do-not-contact restriction recorded or kept (stored, never contacted).',
    );
    expect(screen.getByTestId('results-reconciliation')).toHaveTextContent('2 rows in the file = 2 imported + 0 failed + 0 not sent');
  });
});
