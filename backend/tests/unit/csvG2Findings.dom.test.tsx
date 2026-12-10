/**
 * @jest-environment jsdom
 *
 * G-2 (independent review of 489549d50) - the CSV import wizard's findings, rendered:
 *
 *   F-1  "Keep as note" is ONE state: it answers the column (badge, needs-action, counts, summary agree) and unticking
 *        restores the undecided state (G's P2: a RED "Org" row).
 *   F-2  the server's aiStatus {state, reason} drives the badge, its tooltip and ONE note, per reason; no second
 *        "AI was unavailable" sentence; deterministic rows never shown as AI.
 *   F-3  a decided row says "Original confidence", never "AI confidence" for an evidence-based score.
 *   F-4  opt-out blocks and unsubmittable destinations are part of THE column state (row, counts, summary, Continue).
 *   F-5  a weak AI optOut guess on an ordinary heading keeps Ignore; real opt-out columns (heading / values) do not.
 *   F-6  Change file resets the governance confirmation (G's P7 / mutation M10).
 *   F-8  Validation is a real current stage; the summary shows while the first proposal loads; the results summary
 *        shows actual outcomes, not the forecast.
 *
 * With CSV_EVIDENCE_DIR set, selected screens are written there for the screenshot harness.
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
    get isGateClosed() { return false; }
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

const green = row('Job Title', {
  status: 'high_confidence_suggestion', requiresTenantApproval: false,
  candidate: cand('jobTitle', ['exact_synonym', 'samples_conform', 'model_vote']),
  model: { selfReportedConfidence: 0.97, reasoning: null },
});
const amber = row('Email', {
  candidate: cand('email', ['exact_synonym', 'samples_conform'], 'lowercase_email'),
  ambiguity: { reason: 'identity_critical', question: 'Please confirm it is Email address.', options: [] },
});
/** G's P2: a RED "Org" row. */
const red = row('Org', {
  candidate: cand('companyName', ['token_overlap:0.40', 'model_vote'], 'trim', 'company'),
  alternatives: [cand('companyDomain', ['token_overlap:0.30'], 'url_to_domain', 'company')],
  model: { selfReportedConfidence: 0.99, reasoning: null },
  ambiguity: { reason: 'polysemous_header', question: 'Is "Org" the Company name?', options: [] },
});
const governance = row('Unsubscribe', {
  candidate: cand('optOut', ['exact_synonym', 'samples_conform']),
  ambiguity: { reason: 'contact_restriction', question: '"Unsubscribe" would record that people must not be contacted.', options: [] },
});

const proposalFor = (proposals: unknown[], over: Record<string, unknown> = {}) => ({
  version: 'pi-ldb.mapping.1', sourceSchemaFingerprint: 'a'.repeat(64), proposals, requiresReview: true,
  profile: null, profileRead: 'none', degraded: [], allowedTargets: ALLOWED, aiAssisted: true,
  aiStatus: { state: 'assisted', reason: null, retryable: false }, ...over,
});

const fileOf = (name: string, text: string) => ({ name, size: text.length, type: 'text/csv', text: async () => text }) as unknown as File;

async function chooseFile(name: string, text: string) {
  await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => { fireEvent.change(input, { target: { files: [fileOf(name, text)] } }); });
}

async function upload(name: string, text: string, proposal: unknown) {
  requestMappingProposal.mockResolvedValueOnce(proposal);
  render(<ImportWizard companyId={COMPANY} companyName="Acme Holdings" />);
  await chooseFile(name, text);
  await waitFor(() => expect(screen.getByTestId('mapping-review')).toBeInTheDocument());
}

const rowEl = (col: string) => screen.getByTestId(`mapping-row-${col}`);
const continueButton = () => screen.getByRole('button', { name: /^Continue$/ });
const destination = (col: string) => screen.getByLabelText(`Destination for ${col}`) as HTMLSelectElement;
const summary = () => screen.getByTestId('import-file-summary');
const unresolvedLine = () => within(summary()).getByTestId('summary-unresolved');
const categoryCounts = () => screen.getByTestId('mapping-category-counts');
const ignoreOffered = (col: string) => [...destination(col).options].some((o) => o.value === IGNORE_VALUE && !o.disabled);

beforeEach(() => {
  jest.clearAllMocks();
  getImportAvailability.mockResolvedValue({ state: 'allowed' });
  approveMappingProfile.mockRejectedValue(new ImportApiError('n/a', 'MAPPING_PROFILE_STORE_UNAVAILABLE', 501));
  submitChunks.mockImplementation(async (args: { records: unknown[] }) => ({
    outcomes: args.records.map((_, i) => ({ externalId: `csv:${i}`, ok: true, prospectId: `p-${i}` })),
    succeeded: args.records.length, failed: 0, recordsSent: args.records.length, transportError: null, unknownCount: 0, aborted: false,
  }));
});

/* ── F-1 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-1: "Keep as note" is ONE state', () => {
  const FILE = ['Job Title,Org', 'CTO,Acme', 'CFO,Navy'].join(NL);

  it('RED-FIRST (P2): ticking it on a RED "Org" row answers the column - badge, needs-action, actions, counts and summary agree', async () => {
    await upload('p2.csv', FILE, proposalFor([green, red]));
    expect(unresolvedLine()).toHaveTextContent('1 column needs a decision');

    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('checkbox')); });
    snapshot('14-keep-as-note-answered');
    expect(within(rowEl('Org')).getByTestId('decision-Org')).toHaveTextContent('User confirmed - kept as a note');
    expect(rowEl('Org')).toHaveAttribute('data-needs-action', 'false');
    expect(within(rowEl('Org')).queryByRole('button', { name: 'Leave out Org' })).not.toBeInTheDocument();
    expect(categoryCounts()).toHaveTextContent('1 user confirmed · 0 review required · 0 unresolved');
    expect(unresolvedLine()).toHaveTextContent('No columns need a decision');
    expect(screen.queryByText(/still needs? a decision/)).not.toBeInTheDocument();
    expect(continueButton()).toBeEnabled();
  });

  it('RED-FIRST: unticking restores the undecided state (no stale "User confirmed")', async () => {
    await upload('p2.csv', FILE, proposalFor([green, red]));
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('checkbox')); });
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('checkbox')); });
    expect(within(rowEl('Org')).queryByTestId('decision-Org')).not.toBeInTheDocument();
    expect(rowEl('Org')).toHaveAttribute('data-needs-action', 'true');
    expect(within(rowEl('Org')).getByRole('button', { name: 'Leave out Org' })).toBeInTheDocument();
    expect(categoryCounts()).toHaveTextContent('0 user confirmed · 0 review required · 1 unresolved');
    expect(unresolvedLine()).toHaveTextContent('1 column needs a decision');
    expect(continueButton()).toBeDisabled();
  });

  it('CONTROL: an explicit "Leave out" then tick/untick returns to the left-out decision, not to undecided', async () => {
    await upload('p2.csv', FILE, proposalFor([green, red]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave out Org' })); });
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('checkbox')); });
    await act(async () => { fireEvent.click(within(rowEl('Org')).getByRole('checkbox')); });
    expect(within(rowEl('Org')).getByTestId('decision-Org')).toHaveTextContent('User confirmed');
    expect(rowEl('Org')).toHaveAttribute('data-needs-action', 'false');
    expect(unresolvedLine()).toHaveTextContent('No columns need a decision');
  });
});

/* ── F-2 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-2: aiStatus drives ONE AI message, per reason', () => {
  const FILE = ['Job Title,Email', 'CTO,ada@example.com'].join(NL);
  const noVote = { ...green, model: null, candidate: cand('jobTitle', ['exact_synonym', 'samples_conform']) };
  const notAi = (aiStatus: unknown) => proposalFor([noVote, amber], { aiAssisted: false, aiStatus });
  const badge = () => screen.getByTestId('ai-status-badge');
  const note = () => screen.getByTestId('mapping-source-note');
  const aiSentences = () => (document.body.textContent ?? '').match(/nothing here (is|was) AI-assisted/g) ?? [];

  it('RED-FIRST: previous_attempt_failed -> "did not finish, or its outcome is unknown"; badge tooltip says the same', async () => {
    await upload('prev.csv', FILE, notAi({ state: 'unavailable', reason: 'previous_attempt_failed', retryable: false }));
    snapshot('15-ai-previous-attempt-unknown');
    expect(note()).toHaveTextContent('did not finish, or its outcome is unknown');
    expect(note()).toHaveTextContent('nothing here is AI-assisted');
    expect(badge()).toHaveAttribute('title', expect.stringContaining('did not finish, or its outcome is unknown'));
    expect(badge()).not.toHaveAttribute('title', expect.stringContaining('not reached'));
    expect(screen.queryByText('AI-assisted mapping')).not.toBeInTheDocument();
  });

  it.each([
    ['no_suggestions', { state: 'no_suggestions', reason: null, retryable: false }, 'answered, but had no usable suggestion'],
    ['not_requested', { state: 'not_requested', reason: null, retryable: false }, 'were not requested for this file'],
    ['insufficient_credits', { state: 'unavailable', reason: 'insufficient_credits', retryable: false }, 'does not have enough credits'],
    ['provider_timeout', { state: 'unavailable', reason: 'provider_timeout', retryable: true }, 'did not respond in time'],
    ['input_too_large', { state: 'unavailable', reason: 'input_too_large', retryable: false }, 'up to 15 columns'],
  ])('RED-FIRST: %s -> its own copy in the note AND the tooltip; never "service was not reached"', async (name, status, words) => {
    await upload(`${name}.csv`, FILE, notAi(status));
    if (name === 'no_suggestions' || name === 'not_requested') snapshot(`16-ai-${name.replace('_', '-')}`);
    expect(note()).toHaveTextContent(words);
    expect(badge().getAttribute('title')).toContain(words);
    expect(badge().getAttribute('title')).not.toMatch(/not reached/);
    expect(badge()).toHaveAttribute('data-ai-state', status.state);
  });

  it('RED-FIRST: ONE message - the forecast panel does not repeat an "AI was unavailable" sentence', async () => {
    await upload('dup.csv', FILE, {
      ...notAi({ state: 'unavailable', reason: 'unknown', retryable: false }),
      degraded: [{ sourceField: '*', cause: 'proposer_unavailable:GatewayProposerError' }],
    });
    // the engine's whole-call degraded entry used to trigger a second, differently worded sentence
    expect(screen.queryByText(/so nothing here was AI-assisted/)).not.toBeInTheDocument();
    expect(aiSentences()).toHaveLength(1);
  });

  it('PIN: aiStatus "assisted" but aiAssisted false is NOT shown as AI', async () => {
    await upload('disagree.csv', FILE, proposalFor([noVote, amber], { aiAssisted: false }));
    expect(screen.queryByText('AI-assisted mapping')).not.toBeInTheDocument();
    expect(note()).toHaveTextContent('nothing here is AI-assisted');
  });

  it('RED-FIRST: assisted - the AI badge; the note does not claim AI for every column; deterministic rows never claim it', async () => {
    await upload('ai.csv', FILE, proposalFor([green, amber]));
    expect(badge()).toHaveTextContent('AI-assisted mapping');
    expect(note()).not.toHaveTextContent(/for each column/);
    expect(within(rowEl('Job Title')).getByTestId('explanation-Job Title')).toHaveTextContent('AI suggested it');
    expect(within(rowEl('Email')).getByTestId('explanation-Email')).not.toHaveTextContent(/AI/);
  });
});

/* ── F-3 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-3: an evidence-based score is never called "AI confidence"', () => {
  it('RED-FIRST: a confirmed row with NO model vote says "Original confidence: 89%"', async () => {
    await upload('f3.csv', ['Email', 'ada@example.com'].join(NL), proposalFor([amber]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    const shown = within(rowEl('Email')).getByTestId('confidence-Email');
    expect(shown).toHaveTextContent('Original confidence: 89%');
    expect(shown).not.toHaveTextContent(/AI/);
  });
});

/* ── F-4 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-4: opt-out blocks are part of THE column state', () => {
  /** A column the engine maps confidently, whose VALUES are yes/no (the guard's value detection). */
  const flag = row('Flag', {
    status: 'high_confidence_suggestion', requiresTenantApproval: false,
    candidate: cand('jobTitle', ['exact_synonym', 'samples_conform']),
  });

  it('RED-FIRST: a value-detected opt-out column needs action, counts as unresolved, and matches the summary', async () => {
    await upload('flag.csv', ['Job Title,Flag', 'CTO,yes', 'CFO,no', 'CEO,yes'].join(NL), proposalFor([green, flag]));
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent("Column 'Flag'");
    expect(rowEl('Flag')).toHaveAttribute('data-needs-action', 'true');
    expect(within(rowEl('Flag')).getByTestId('action-blocked-Flag')).toHaveTextContent('Resolve the opt-out notice below');
    expect(categoryCounts()).toHaveTextContent('1 unresolved');
    expect(unresolvedLine()).toHaveTextContent('1 column needs a decision');
    expect(screen.getByText('1 column still needs a decision')).toBeInTheDocument();
    expect(continueButton()).toBeDisabled();
  });

  it('RED-FIRST: an Unsubscribe column moved to Job title is NOT "Not imported" - it asks for an opt-out destination', async () => {
    await upload('moved.csv', ['Job Title,Unsubscribe', 'CTO,yes', 'CFO,no'].join(NL), proposalFor([green, governance]));
    await act(async () => { fireEvent.change(destination('Unsubscribe'), { target: { value: 'jobTitle' } }); });
    expect(within(rowEl('Unsubscribe')).queryByText('Not imported')).not.toBeInTheDocument();
    expect(within(rowEl('Unsubscribe')).getByText('Choose an opt-out destination')).toBeInTheDocument();
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
    expect(categoryCounts()).toHaveTextContent('1 unresolved');
    expect(unresolvedLine()).toHaveTextContent('1 column needs a decision');
    expect(continueButton()).toBeDisabled();
  });

  it('CONTROL: confirming "not an opt-out" clears the column everywhere at once', async () => {
    await upload('flag.csv', ['Job Title,Flag', 'CTO,yes', 'CFO,no', 'CEO,yes'].join(NL), proposalFor([green, flag]));
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: "Column 'Flag' is not an opt-out" })); });
    await act(async () => { fireEvent.change(destination('Flag'), { target: { value: 'jobTitle' } }); });
    expect(rowEl('Flag')).toHaveAttribute('data-needs-action', 'false');
    expect(categoryCounts()).toHaveTextContent('0 unresolved');
    expect(unresolvedLine()).toHaveTextContent('No columns need a decision');
  });
});

/* ── F-5 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-5: governance from heading / values, not an AI guess alone', () => {
  /** A weak (RED) AI optOut guess on an ordinary heading with ordinary values. */
  const weakGuess = row('Org', {
    candidate: cand('optOut', ['token_overlap:0.20', 'model_vote']),
    model: { selfReportedConfidence: 0.9, reasoning: null },
  });

  it('RED-FIRST: the weak guess keeps "Ignore" and "Keep as note", is not governance, and can be left out', async () => {
    await upload('weak.csv', ['Job Title,Org', 'CTO,Acme', 'CFO,Navy'].join(NL), proposalFor([green, weakGuess]));
    expect(rowEl('Org')).toHaveAttribute('data-band', 'red');
    expect(rowEl('Org')).toHaveAttribute('data-governance', 'false');
    expect(destination('Org').value).toBe(IGNORE_VALUE);
    expect(ignoreOffered('Org')).toBe(true);
    expect(within(rowEl('Org')).queryByTestId('ignore-refused-Org')).not.toBeInTheDocument();
    expect(within(rowEl('Org')).getByRole('checkbox')).toBeInTheDocument(); // keep as note
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave out Org' })); });
    expect(continueButton()).toBeEnabled();
  });

  it('CONTROL: real opt-out columns - by heading AND by values - lose Ignore / Keep-as-note and need explicit confirmation', async () => {
    const flag = row('Flag', { candidate: cand('optOut', ['token_overlap:0.20', 'model_vote']), model: { selfReportedConfidence: 0.9, reasoning: null } });
    // 'Flag' holds opt-out WORDS (the guard's non-overridable value detection); a plain yes/no column is the
    // overridable case, which keeps Ignore (owner UAT 5, csvImportUat.dom) and is blocked by the guard instead.
    await upload('real.csv', ['Unsubscribe,Flag', 'yes,unsubscribed', 'no,no'].join(NL), proposalFor([governance, flag]));
    for (const col of ['Unsubscribe', 'Flag']) {
      expect(rowEl(col)).toHaveAttribute('data-governance', 'true');
      expect(ignoreOffered(col)).toBe(false);
      expect(within(rowEl(col)).queryByText('Keep the values as a note')).not.toBeInTheDocument();
      expect(rowEl(col)).toHaveAttribute('data-needs-action', 'true');
    }
    expect(continueButton()).toBeDisabled();
  });
});

/* ── F-6 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-6: Change file resets the governance confirmation (P7, kills M10)', () => {
  it('MUTATION-RED (M10): confirm the opt-out meaning, Change file, the SAME file again -> the confirmation is gone', async () => {
    const FILE = ['Email,Unsubscribe', 'ada@example.com,yes', 'grace@navy.mil,no'].join(NL);
    const p = proposalFor([amber, governance]);
    await upload('gov.csv', FILE, p);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    await waitFor(() => expect(continueButton()).toBeEnabled());

    await act(async () => { fireEvent.click(within(summary()).getByRole('button', { name: 'Change file' })); });
    requestMappingProposal.mockResolvedValueOnce(p);
    await chooseFile('gov.csv', FILE);
    await waitFor(() => expect(screen.getByTestId('mapping-review')).toBeInTheDocument());
    expect(destination('Unsubscribe').value).toBe('optOut');
    expect(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })).not.toBeChecked();
    expect(rowEl('Unsubscribe')).toHaveAttribute('data-needs-action', 'true');
    expect(within(rowEl('Unsubscribe')).queryByTestId('decision-Unsubscribe')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
    expect(continueButton()).toBeDisabled();
  });
});

/* ── F-8 ──────────────────────────────────────────────────────────────────── */

describe('G-2 F-8: stages, the loading summary and the results summary', () => {
  const currentStep = () => within(summary()).getByRole('listitem', { current: 'step' });
  const confident = (col: string, key: string, tr = 'trim') => row(col, {
    status: 'high_confidence_suggestion', requiresTenantApproval: false, candidate: cand(key, ['exact_synonym', 'samples_conform'], tr),
  });

  it('RED-FIRST: with every column decided but rows forecast to be rejected, Validation is the current stage', async () => {
    // row 3 has no identity (forecast rejected)
    await upload('val.csv', ['Email,Job Title', 'ada@example.com,CTO', ',CFO'].join(NL), proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Job Title', 'jobTitle')]));
    expect(unresolvedLine()).toHaveTextContent('No columns need a decision');
    expect(currentStep()).toHaveTextContent('Validation');
    expect(within(summary()).getByTestId('summary-stage')).toHaveTextContent('Validation');
    snapshot('17-stage-validation');
  });

  it('CONTROL: a clean file with every column decided is at Preview', async () => {
    await upload('clean.csv', ['Email,Job Title', 'ada@example.com,CTO'].join(NL), proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Job Title', 'jobTitle')]));
    expect(currentStep()).toHaveTextContent('Preview');
  });

  it('RED-FIRST: the file summary is shown while the FIRST proposal is still loading', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    requestMappingProposal.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    render(<ImportWizard companyId={COMPANY} companyName="Acme Holdings" />);
    await chooseFile('loading.csv', ['Email,Job Title', 'ada@example.com,CTO', 'bob@example.com,CEO'].join(NL));
    expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('loading.csv');
    expect(within(summary()).getByTestId('summary-rows')).toHaveTextContent('2 rows');
    expect(within(summary()).getByTestId('summary-columns')).toHaveTextContent('2 columns');
    expect(within(summary()).getByTestId('summary-loading')).toHaveTextContent('Nothing has been imported');
    expect(currentStep()).toHaveTextContent('Mapping');
    snapshot('18-summary-while-loading');
    await act(async () => { resolve(proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Job Title', 'jobTitle')])); });
    await waitFor(() => expect(screen.getByTestId('mapping-review')).toBeInTheDocument());
    expect(screen.getAllByTestId('import-file-summary')).toHaveLength(1);
  });

  it('RED-FIRST: the results summary shows the ACTUAL outcome, not the forecast', async () => {
    submitChunks.mockImplementation(async () => ({
      outcomes: [
        { externalId: 'csv:a', ok: true, prospectId: 'p-a' },
        { externalId: 'csv:b', ok: false, rejection: 'identity_failed', error: 'x' },
      ],
      succeeded: 1, failed: 1, recordsSent: 2, transportError: null, unknownCount: 0, aborted: false,
    }));
    await upload('res.csv', ['Email,Job Title', 'ada@example.com,CTO', 'bob@example.com,CEO'].join(NL), proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Job Title', 'jobTitle')]));
    await act(async () => { fireEvent.click(continueButton()); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(screen.getByText(/Import finished with problems/i)).toBeInTheDocument());
    expect(within(summary()).getByTestId('summary-actual')).toHaveTextContent('2 rows = 1 imported + 1 failed + 0 not sent');
    expect(within(summary()).queryByTestId('import-row-counts')).not.toBeInTheDocument();
    expect(summary()).not.toHaveTextContent(/importable|will be rejected/);
    expect(screen.getByTestId('results-reconciliation')).toHaveTextContent('2 rows in the file = 1 imported + 1 failed + 0 not sent');
    snapshot('19-results-actual-summary');
  });
});
