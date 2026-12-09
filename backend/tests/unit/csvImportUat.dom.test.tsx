/**
 * @jest-environment jsdom
 *
 * CSV import owner UAT (2026-12-07) - the wizard findings, DOM level.
 *
 *   1. The mapping step shows the uploaded file's name.
 *   2. ONE persistent file summary on every step (mapping, confirm, results): file name, rows, columns,
 *      active company, current stage, unresolved mapping count.
 *   4. "Change file" on the mapping AND confirm steps resets every file-derived decision: no mapping and no
 *      "not an opt-out" confirmation from file A survives into file B.
 *   5. An opt-out HEADING column is not offered "Ignore this column" (the guard would refuse it anyway).
 *   6. One source of truth for the row counts: total = importable + rejected + not sent, the SAME numbers on
 *      the mapping, confirm and results pages.
 *
 * Collaborators are mocked at the module boundary, as in csvClientWizard.dom.test.tsx.
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const requestMappingProposal = jest.fn();
const approveMappingProfile = jest.fn();
const submitChunks = jest.fn();
const getImportAvailability = jest.fn();

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn() }));

jest.mock('@/components/prospects/import/importClient', () => {
  class ImportApiError extends Error {
    constructor(message: string, readonly code: string | null, readonly status: number) {
      super(message);
    }
    get isGateClosed() {
      return this.code === 'LEAD_INGESTION_DISABLED' || this.code === 'PROSPECT_IMPORT_DISABLED';
    }
    get isProfileStoreUnavailable() {
      return this.code === 'MAPPING_PROFILE_STORE_UNAVAILABLE';
    }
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

jest.mock('@/components/lead-intelligence/leadIntelligenceClient', () => ({
  invalidateLeadIntelligenceReads: jest.fn(),
}));
jest.mock('swr', () => ({ useSWRConfig: () => ({ mutate: jest.fn() }) }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ImportWizard = require('../../../components/prospects/import/ImportWizard').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ImportApiError } = require('@/components/prospects/import/importClient');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { IGNORE_VALUE } = require('../../../components/prospects/import/MappingRow');

const COMPANY = '00000000-0000-4000-8000-0000000000aa';
const COMPANY_NAME = 'Acme Holdings';
const NL = String.fromCharCode(10);

const target = (key: string, label: string, entity: 'contact' | 'company', dataType: string) => ({
  key, entity, label, description: `${label} description`, dataType, submittable: true,
});

const ALLOWED = [
  target('email', 'Email address', 'contact', 'email'),
  target('phone', 'Phone number', 'contact', 'phone'),
  target('fullName', 'Full name', 'contact', 'text'),
  target('jobTitle', 'Job title', 'contact', 'text'),
  target('companyName', 'Company name', 'company', 'text'),
  target('optOut', 'Opted out (all channels)', 'contact', 'text'),
  target('emailOptOut', 'Opted out of email', 'contact', 'text'),
  target('phoneOptOut', 'Opted out of calls', 'contact', 'text'),
  target('consentWithdrawn', 'Consent withdrawn', 'contact', 'text'),
];

const confident = (sourceField: string, key: string, transformation = 'trim') => ({
  sourceField,
  status: 'high_confidence_suggestion',
  candidate: { target: key, entity: 'contact', score: 0.95, evidence: ['exact_synonym', 'samples_conform'], dataTypeCompatibility: 'compatible', transformation },
  alternatives: [],
  ambiguity: null,
  reasoning: 'r',
  requiresTenantApproval: false,
  provenance: 'deterministic',
  validation: null,
  model: null,
});

const unmapped = (sourceField: string) => ({
  sourceField,
  status: 'unmapped',
  candidate: null,
  alternatives: [],
  ambiguity: null,
  reasoning: 'r',
  requiresTenantApproval: false,
  provenance: 'deterministic',
  validation: null,
  model: null,
});

const proposalFor = (proposals: unknown[]) => ({
  version: 'pi-ldb.mapping.1',
  sourceSchemaFingerprint: 'a'.repeat(64),
  proposals,
  requiresReview: false,
  profile: null,
  degraded: [],
  allowedTargets: ALLOWED,
  aiAssisted: false,
});

const fileOf = (name: string, text: string) => ({ name, size: text.length, type: 'text/csv', text: async () => text }) as unknown as File;

async function chooseFile(name: string, text: string) {
  await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [fileOf(name, text)] } });
  });
  await waitFor(() => expect(screen.getByText(/Check the destinations/i)).toBeInTheDocument());
}

async function upload(name: string, text: string, companyName: string | undefined = COMPANY_NAME) {
  render(<ImportWizard companyId={COMPANY} companyName={companyName} />);
  await chooseFile(name, text);
}

const continueButton = () => screen.getByRole('button', { name: /^Continue$/ });
const summary = () => screen.getByTestId('import-file-summary');
const destination = (column: string) => screen.getByLabelText(`Destination for ${column}`) as HTMLSelectElement;

beforeEach(() => {
  jest.clearAllMocks();
  getImportAvailability.mockResolvedValue({ state: 'allowed' });
  approveMappingProfile.mockRejectedValue(new ImportApiError('n/a', 'MAPPING_PROFILE_STORE_UNAVAILABLE', 501));
  submitChunks.mockImplementation(async (args: { records: unknown[] }) => ({
    outcomes: args.records.map((_, i) => ({ externalId: `csv:${i}`, ok: true, prospectId: `p-${i}` })),
    succeeded: args.records.length,
    failed: 0,
    recordsSent: args.records.length,
    transportError: null,
    unknownCount: 0,
    aborted: false,
  }));
});

/* ── 1 + 2. the file summary ─────────────────────────────────────────────── */

const SUMMARY_FILE = ['Email,Full Name,Unsubscribe', 'ada@example.com,Ada,yes', 'grace@navy.mil,Grace,no'].join(NL);

describe('1/2 - one persistent file summary on every step', () => {
  it('RED-FIRST: the mapping step names the uploaded file', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload('spring-leads.csv', SUMMARY_FILE);
    expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('spring-leads.csv');
  });

  it('shows rows, columns, company, stage and the unresolved count; the same component on mapping, confirm and results', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload('spring-leads.csv', SUMMARY_FILE);

    // mapping: the Unsubscribe column still needs a decision (it blocks Continue)
    expect(within(summary()).getByTestId('summary-rows')).toHaveTextContent('2 rows');
    expect(within(summary()).getByTestId('summary-columns')).toHaveTextContent('3 columns');
    expect(within(summary()).getByTestId('summary-company')).toHaveTextContent(COMPANY_NAME);
    expect(within(summary()).getByTestId('summary-stage')).toHaveTextContent('Mapping');
    // §9: file size and the six stages, with the current one marked
    expect(within(summary()).getByTestId('summary-file-size')).toHaveTextContent(`${SUMMARY_FILE.length} B`);
    expect(within(summary()).getByTestId('summary-steps')).toHaveTextContent('✓ UploadMappingValidationPreviewConfirmationResults');
    expect(within(summary()).getByRole('listitem', { current: 'step' })).toHaveTextContent('Mapping');
    expect(within(summary()).getByTestId('summary-unresolved')).toHaveTextContent('1 column needs a decision');
    expect(continueButton()).toBeDisabled(); // the scenario: the count names a REAL blocker

    await act(async () => {
      fireEvent.change(destination('Unsubscribe'), { target: { value: 'optOut' } });
    });
    // Owner brief 2026-12-07: a restriction column's meaning is confirmed explicitly, whatever the confidence.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    await waitFor(() => expect(within(summary()).getByTestId('summary-unresolved')).toHaveTextContent('No columns need a decision'));
    // every column decided: validation has run, the tenant is previewing
    expect(within(summary()).getByRole('listitem', { current: 'step' })).toHaveTextContent('Preview');
    expect(continueButton()).toBeEnabled();

    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('spring-leads.csv');
    expect(within(summary()).getByTestId('summary-stage')).toHaveTextContent('Confirmation');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(screen.getByText(/Import complete/i)).toBeInTheDocument());
    expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('spring-leads.csv');
    expect(within(summary()).getByTestId('summary-stage')).toHaveTextContent('Results');
    expect(within(summary()).getByTestId('summary-company')).toHaveTextContent(COMPANY_NAME);
    expect(screen.getAllByTestId('import-file-summary')).toHaveLength(1);

    // Owner UAT 3: the file name and a per-file batch reference travel BESIDE the records, never inside one.
    const args = submitChunks.mock.calls[0][0];
    expect(args.importFile.fileName).toBe('spring-leads.csv');
    expect(args.importFile.batchRef).toMatch(/^imp_[0-9a-f]{24}$/);
    expect(JSON.stringify(args.records)).not.toContain('spring-leads');
  });

  it('a company name that is not available yet is never invented', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email')]));
    await upload('a.csv', ['Email', 'ada@example.com'].join(NL), '');
    expect(within(summary()).getByTestId('summary-company')).toHaveTextContent('The selected company');
  });
});

/* ── 4. Change file ──────────────────────────────────────────────────────── */

const FILE_A = ['Email,Contact,Flag', 'ada@example.com,Ada,Y', 'grace@navy.mil,Grace,N'].join(NL);
const FILE_B = ['Contact,Flag,Phone', 'Bob,Y,+44 20 7946 0000', 'Cy,N,+44 20 7946 0001'].join(NL);

const proposalA = () => proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Contact'), unmapped('Flag')]);
const proposalB = () => proposalFor([unmapped('Contact'), unmapped('Flag'), confident('Phone', 'phone', 'digits_only_phone')]);

async function mapFileAWithConfirmation() {
  requestMappingProposal.mockResolvedValueOnce(proposalA());
  await upload('file-a.csv', FILE_A);
  await act(async () => {
    fireEvent.change(destination('Contact'), { target: { value: 'fullName' } });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('checkbox', { name: "Column 'Flag' is not an opt-out" }));
  });
  await waitFor(() => expect(continueButton()).toBeEnabled());
  // the scenario exists: A's override and A's confirmation are both in force
  expect(destination('Contact').value).toBe('fullName');
  expect(screen.getByTestId('not-opt-out-confirmed')).toHaveTextContent(/Flag/);
}

async function assertFileBStartsClean() {
  expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('file-b.csv');
  expect(screen.queryByText('file-a.csv')).not.toBeInTheDocument();
  // no mapping from A: Contact is back to B's own (unanswered) proposal
  expect(destination('Contact').value).toBe(IGNORE_VALUE);
  expect(destination('Phone').value).toBe('phone');
  expect(screen.queryByLabelText('Destination for Email')).not.toBeInTheDocument();
  // no confirmation from A: B's Flag column is blocked again and unconfirmed
  expect(screen.queryByTestId('not-opt-out-confirmed')).not.toBeInTheDocument();
  expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Column 'Flag' holds yes\/no values/);
  expect(screen.getByRole('checkbox', { name: "Column 'Flag' is not an opt-out" })).not.toBeChecked();
  expect(continueButton()).toBeDisabled();
  // B's proposal was asked for with B's headings only
  expect(requestMappingProposal).toHaveBeenLastCalledWith(expect.objectContaining({ headers: ['Contact', 'Flag', 'Phone'] }));
}

describe('4 - "Change file" resets every file-derived decision', () => {
  it('RED-FIRST: from the mapping step, no mapping or confirmation from file A reaches file B', async () => {
    await mapFileAWithConfirmation();
    await act(async () => { fireEvent.click(within(summary()).getByRole('button', { name: 'Change file' })); });
    requestMappingProposal.mockResolvedValueOnce(proposalB());
    await chooseFile('file-b.csv', FILE_B);
    await assertFileBStartsClean();
  });

  it('RED-FIRST: from the confirm step too', async () => {
    await mapFileAWithConfirmation();
    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    expect(screen.getByTestId('not-opt-out-confirmations')).toHaveTextContent('Flag');
    await act(async () => { fireEvent.click(within(summary()).getByRole('button', { name: 'Change file' })); });
    expect(screen.queryByText(/Ready to import/i)).not.toBeInTheDocument();
    requestMappingProposal.mockResolvedValueOnce(proposalB());
    await chooseFile('file-b.csv', FILE_B);
    await assertFileBStartsClean();
  });

  it('RED-FIRST: a re-check for file A that answers AFTER the change never lands on file B', async () => {
    const ambiguousCompany = {
      ...unmapped('Company'),
      status: 'review_required',
      requiresTenantApproval: true,
      ambiguity: {
        reason: 'entity_ambiguous',
        question: '"Company" could be the employer or your reference.',
        options: [
          { target: 'companyName', label: "The employer's name", rationale: 'r' },
          { target: null, label: 'Ignore this column', rationale: 'r' },
        ],
      },
    };
    requestMappingProposal.mockResolvedValueOnce(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Contact'), ambiguousCompany]));
    await upload('file-a.csv', ['Email,Contact,Company', 'ada@example.com,Ada,Acme'].join(NL));

    let answerLate: (v: unknown) => void = () => undefined;
    requestMappingProposal.mockImplementationOnce(() => new Promise((resolve) => { answerLate = resolve; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Re-check the other columns/ })); });

    await act(async () => { fireEvent.click(within(summary()).getByRole('button', { name: 'Change file' })); });
    requestMappingProposal.mockResolvedValueOnce(proposalB());
    await chooseFile('file-b.csv', FILE_B);
    expect(destination('Contact').value).toBe(IGNORE_VALUE);

    // file A's re-check now answers, proposing Contact -> fullName for A's headings
    await act(async () => {
      answerLate(proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Contact', 'fullName'), confident('Company', 'companyName')]));
    });
    expect(within(summary()).getByTestId('summary-file-name')).toHaveTextContent('file-b.csv');
    expect(destination('Contact').value).toBe(IGNORE_VALUE);
    expect(screen.queryByLabelText('Destination for Company')).not.toBeInTheDocument();
    expect(destination('Phone').value).toBe('phone');
  });

  it('nothing is submitted by changing the file, and the summary is gone until a new file is read', async () => {
    await mapFileAWithConfirmation();
    await act(async () => { fireEvent.click(within(summary()).getByRole('button', { name: 'Change file' })); });
    expect(screen.queryByTestId('import-file-summary')).not.toBeInTheDocument();
    expect(screen.getByText(/Choose a file/i)).toBeInTheDocument();
    expect(submitChunks).not.toHaveBeenCalled();
  });
});

/* ── 5. no "Ignore" for an opt-out heading ───────────────────────────────── */

const ignoreOption = (column: string) =>
  [...destination(column).options].find((o) => o.value === IGNORE_VALUE) ?? null;

describe('5 - an opt-out heading column is not offered "Ignore this column"', () => {
  it('RED-FIRST: "Unsubscribe" offers no selectable Ignore option and no "keep as a note"', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload('a.csv', SUMMARY_FILE);
    const option = ignoreOption('Unsubscribe');
    // Either absent or disabled; never a selectable "Ignore this column".
    expect(option === null || option.disabled).toBe(true);
    expect([...destination('Unsubscribe').options].some((o) => !o.disabled && /Ignore this column/.test(o.text))).toBe(false);
    expect(screen.getByTestId('ignore-refused-Unsubscribe')).toHaveTextContent(/cannot be ignored/);
    // the guard still refuses the (unanswered = ignored) column, exactly as before
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Column 'Unsubscribe' may be an opt-out/);
    expect(continueButton()).toBeDisabled();
  });

  it('an exact restriction field name ("optOut") is treated the same way', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('optOut')]));
    await upload('a.csv', ['Email,optOut', 'ada@example.com,yes'].join(NL));
    const option = ignoreOption('optOut');
    expect(option === null || option.disabled).toBe(true);
  });

  it('CONTROL: an ordinary column still offers "Ignore this column" and "keep as a note"', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload('a.csv', SUMMARY_FILE);
    const option = ignoreOption('Full Name');
    expect(option).not.toBeNull();
    expect(option!.disabled).toBe(false);
    expect(option!.text).toBe('Ignore this column');
    expect(screen.queryByTestId('ignore-refused-Full Name')).not.toBeInTheDocument();
  });

  it('CONTROL: a VALUE-detected yes/no column (overridable) keeps its Ignore option', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Flag')]));
    await upload('a.csv', ['Email,Flag', 'ada@example.com,Y', 'grace@navy.mil,N'].join(NL));
    const option = ignoreOption('Flag');
    expect(option).not.toBeNull();
    expect(option!.disabled).toBe(false);
  });
});

/* ── 6. one source of truth for the counts ──────────────────────────────── */

// Row 2 valid; row 3 no identity (sent, the server will reject it); row 4 nothing usable (not sent); row 5 valid.
const MIXED_FILE = ['Email,Full Name', 'ada@example.com,Ada', ',Grace', 'not-an-email,', 'bob@example.com,Bob'].join(NL);

const countsText = () => within(summary()).getByTestId('import-row-counts').textContent;

describe('6 - the row counts reconcile and agree on every page', () => {
  it('RED-FIRST: total = importable + rejected + not sent, identical on mapping, confirm and results', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]),
    );
    submitChunks.mockImplementation(async (args: { records: unknown[] }) => ({
      outcomes: [
        { externalId: 'csv:a', ok: true, prospectId: 'p-a' },
        { externalId: 'csv:g', ok: false, rejection: 'invalid_input', error: 'no identity' },
        { externalId: 'csv:b', ok: true, prospectId: 'p-b' },
      ].slice(0, args.records.length),
      succeeded: 2,
      failed: 1,
      recordsSent: args.records.length,
      transportError: null,
      unknownCount: 0,
      aborted: false,
    }));
    await upload('mixed.csv', MIXED_FILE);

    const onMapping = countsText();
    expect(within(summary()).getByTestId('count-total')).toHaveTextContent('4');
    expect(within(summary()).getByTestId('count-importable')).toHaveTextContent('2');
    expect(within(summary()).getByTestId('count-rejected')).toHaveTextContent('1');
    expect(within(summary()).getByTestId('count-withheld')).toHaveTextContent('1');
    expect(onMapping).toBe('4 rows = 2 importable + 1 will be rejected + 1 will not be sent');
    // never "all records look importable" while a row is forecast to be rejected
    expect(screen.queryByText(/All \d+ records? look importable/)).not.toBeInTheDocument();

    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    expect(countsText()).toBe(onMapping);
    expect(screen.getByTestId('confirm-importable')).toHaveTextContent('2');
    // the 3 records sent = 2 importable + 1 the server is expected to reject; the button says so
    const send = screen.getByRole('button', { name: /^Send 3 records \(2 importable\)$/ });

    await act(async () => { fireEvent.click(send); });
    await waitFor(() => expect(screen.getByText(/Import finished with problems/i)).toBeInTheDocument());
    // G-2 F-8: after the import the summary shows what HAPPENED, reconciling with the results line - not the forecast.
    expect(within(summary()).getByTestId('summary-actual')).toHaveTextContent('4 rows = 2 imported + 1 failed + 1 not sent');
    expect(within(summary()).queryByTestId('import-row-counts')).not.toBeInTheDocument();
    expect(screen.getByTestId('results-reconciliation')).toHaveTextContent(
      '4 rows in the file = 2 imported + 1 failed + 1 not sent',
    );
    expect(submitChunks.mock.calls[0][0].records).toHaveLength(3);
  });

  it('CONTROL: a clean file still says every record looks importable, with the same numbers', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]),
    );
    await upload('clean.csv', ['Email,Full Name', 'ada@example.com,Ada', 'bob@example.com,Bob'].join(NL));
    expect(countsText()).toBe('2 rows = 2 importable + 0 will be rejected + 0 will not be sent');
    expect(screen.getByText(/All 2 records look importable/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Import 2 records$/ })).toBeEnabled();
  });
});
