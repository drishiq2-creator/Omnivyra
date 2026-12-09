/**
 * @jest-environment jsdom
 *
 * CSV client (2026-12-06) - the import wizard's safety and honesty fixes, DOM level.
 *
 *   1. An opt-out column can never be dropped: unmapped it BLOCKS Continue (named),
 *      mapped it reaches the submitted record. Each block has a control that passes.
 *   2. Per-row issues name the FILE row.
 *   3. Results name the file row, say "outcome unknown" for a lost chunk, and a retry
 *      merges into the original results by position.
 *   4. A file that is probably not UTF-8 is called out.
 *   5. Per-company availability is checked before a file can be chosen.
 *
 * Collaborators are mocked at the module boundary, as in piLdbImportWizard.dom.test.tsx.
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

const COMPANY = '00000000-0000-4000-8000-0000000000aa';

const target = (key: string, label: string, entity: 'contact' | 'company', dataType: string) => ({
  key, entity, label, description: `${label} description`, dataType, submittable: true,
});

const ALLOWED = [
  target('email', 'Email address', 'contact', 'email'),
  target('phone', 'Phone number', 'contact', 'phone'),
  target('fullName', 'Full name', 'contact', 'text'),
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

const fileOf = (text: string) => ({ name: 'p.csv', type: 'text/csv', text: async () => text }) as unknown as File;

async function upload(text: string) {
  render(<ImportWizard companyId={COMPANY} />);
  await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  await act(async () => {
    fireEvent.change(input, { target: { files: [fileOf(text)] } });
  });
  await waitFor(() => expect(screen.getByText(/Check the destinations/i)).toBeInTheDocument());
}

const continueButton = () => screen.getByRole('button', { name: /^Continue$/ });

const OPT_OUT_FILE = ['Email,Full Name,Unsubscribe', 'ada@example.com,Ada,yes', 'grace@navy.mil,Grace,no'].join('\n');
const CONTROL_FILE = ['Email,Full Name', 'ada@example.com,Ada', 'grace@navy.mil,Grace'].join('\n');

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

/* ── 1. opt-out preservation ─────────────────────────────────────────────── */

describe('1 - an opt-out column is never dropped', () => {
  it('control: a file with no opt-out column can continue', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]),
    );
    await upload(CONTROL_FILE);
    expect(continueButton()).toBeEnabled();
    expect(screen.queryByTestId('opt-out-blocks')).not.toBeInTheDocument();
  });

  it('RED-FIRST: an unmapped "Unsubscribe" column blocks Continue, naming the column', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload(OPT_OUT_FILE);
    // Before the fix Continue was enabled and the column was silently dropped,
    // so ada@example.com (Unsubscribe = yes) imported as contactable.
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Column 'Unsubscribe' may be an opt-out/);
  });

  it('keeping the column as a note does NOT unblock it', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload(OPT_OUT_FILE);
    const note = screen.queryByRole('checkbox', { name: /note/i });
    if (note) {
      await act(async () => { fireEvent.click(note); });
    }
    expect(continueButton()).toBeDisabled();
  });

  it('mapped to optOut, Continue is enabled and the SUBMITTED record carries optOut', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName'), unmapped('Unsubscribe')]),
    );
    await upload(OPT_OUT_FILE);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for Unsubscribe'), { target: { value: 'optOut' } });
    });
    expect(continueButton()).toBeDisabled(); // mapped, but its meaning is not yet confirmed
    // Owner brief 2026-12-07: a restriction column's meaning is confirmed explicitly, whatever the confidence.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
    await waitFor(() => expect(continueButton()).toBeEnabled());

    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(1));

    const sent = submitChunks.mock.calls[0][0].records;
    expect(sent).toEqual([
      { email: 'ada@example.com', fullName: 'Ada', optOut: 'yes' },
      { email: 'grace@navy.mil', fullName: 'Grace', optOut: 'no' },
    ]);
    // The file row number is client-only and never travels.
    for (const r of sent) {
      expect(Object.keys(r)).not.toEqual(expect.arrayContaining(['row', 'rowNumber', 'sourceRow']));
    }
    expect(JSON.stringify(submitChunks.mock.calls[0][0])).not.toMatch(/rowNumber|sourceRow/);
  });

  it('an unnamed yes/no column ("Flag") is detected by its VALUES and blocks, named', async () => {
    const text = ['Email,Flag', 'ada@example.com,Y', 'grace@navy.mil,N'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Flag')]));
    await upload(text);
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Column 'Flag' holds yes\/no values/);
  });

  it('control: a free-text unmapped column is not flagged by the value detector', async () => {
    const text = ['Email,Notes', 'ada@example.com,met at expo', 'grace@navy.mil,call back'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Notes')]));
    await upload(text);
    expect(continueButton()).toBeEnabled();
  });

  it('Q1: a consent column blocks even when mapped to a restriction, with no override', async () => {
    const text = ['Email,GDPR Consent', 'ada@example.com,yes'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('GDPR Consent')]));
    await upload(text);
    expect(continueButton()).toBeDisabled();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for GDPR Consent'), { target: { value: 'consentWithdrawn' } });
    });
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(
      "Column 'GDPR Consent' records consent (the opposite of an opt-out). Remove it or convert it to an opt-out column (yes = do not contact), then upload again.",
    );
    expect(screen.queryByRole('checkbox', { name: /not an opt-out/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('consent-polarity-warnings')).not.toBeInTheDocument();
  });

  it('Q3: a VALUE-detected column can be confirmed "not an opt-out", which unblocks Continue and imports without it', async () => {
    const text = ['Email,Flag', 'ada@example.com,Y', 'grace@navy.mil,N'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Flag')]));
    await upload(text);
    expect(continueButton()).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: "Column 'Flag' is not an opt-out" }));
    });
    await waitFor(() => expect(continueButton()).toBeEnabled());
    await act(async () => { fireEvent.click(continueButton()); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    expect(screen.getByTestId('not-opt-out-confirmations')).toHaveTextContent(/Flag/);
    // G-C b0fbc4dae finding 4: the confirmation also covers free-text columns, so it must not say "yes/no columns"
    expect(screen.getByTestId('not-opt-out-confirmations')).toHaveTextContent('You confirmed these columns are not opt-outs: Flag');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(1));
    expect(submitChunks.mock.calls[0][0].records).toEqual([{ email: 'ada@example.com' }, { email: 'grace@navy.mil' }]);
    // owner Q3: the confirmation is RECORDED with the import (server: mapping.notOptOutConfirmations)
    expect(submitChunks.mock.calls[0][0].mapping.notOptOutConfirmations).toEqual([{ column: 'Flag' }]);
  });

  it('Q3 CONTROL: with no confirmation the mapping carries no notOptOutConfirmations key', async () => {
    const text = ['Email,Name', 'ada@example.com,Ada', 'grace@navy.mil,Grace'].join(String.fromCharCode(10));
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Name')]));
    await upload(text);
    await waitFor(() => expect(continueButton()).toBeEnabled());
    await act(async () => { fireEvent.click(continueButton()); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(1));
    expect(submitChunks.mock.calls[0][0].mapping).not.toHaveProperty('notOptOutConfirmations');
  });

  it('Q3: a HEADING-matched opt-out column and an exact field name have NO override', async () => {
    const text = ['Email,Unsubscribe,optOut', 'ada@example.com,yes,no'].join('\n');
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Unsubscribe'), unmapped('optOut')]),
    );
    await upload(text);
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Unsubscribe/);
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/optOut/);
    expect(screen.queryByRole('checkbox', { name: /not an opt-out/i })).not.toBeInTheDocument();
  });
});

/* ── 2. per-row issues ───────────────────────────────────────────────────── */

describe('2 - per-row issues name the FILE row', () => {
  it('a bad email on a row with a phone is reported as dropped, imported on phone; a row with no identity as rejected', async () => {
    const text = [
      'Email,Phone',
      'ada@example.com,',
      'not-an-email,+44 20 7946 0958',
      'also-bad,',
    ].join('\n');
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Phone', 'phone', 'digits_only_phone')]),
    );
    await upload(text);
    const issues = screen.getByTestId('row-issues');
    expect(issues).toHaveTextContent("Row 3: Email 'not-an-email' is not valid, dropped; imported on phone");
    // Row 4's only value failed, so nothing is sent for it.
    expect(issues).toHaveTextContent('Row 4 will not be sent');
  });
});

/* ── 3. results ──────────────────────────────────────────────────────────── */

async function importAll(count: number) {
  await act(async () => { fireEvent.click(continueButton()); });
  await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Import ${count} records?$`) }));
  });
  await waitFor(() => expect(screen.getByText(/Import complete|Import finished with problems/i)).toBeInTheDocument());
}

describe('3 - results', () => {
  // A blank line at file row 3 makes the row numbers differ from the record index.
  const TEXT = ['Email', 'a@example.com', '', 'b@example.com', 'c@example.com'].join('\n');

  beforeEach(() => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email')]));
  });

  it('shows the file row number for each record (blank lines counted)', async () => {
    await upload(TEXT);
    await importAll(3);
    const rows = screen.getAllByTestId('result-file-row').map((c) => c.textContent);
    expect(rows).toEqual(['Row 2', 'Row 4', 'Row 5']);
  });

  it('a lost chunk reads "outcome unknown ... retry is safe", never "refused" or "not sent"', async () => {
    submitChunks.mockResolvedValueOnce({
      outcomes: [
        { externalId: 'csv:0', ok: true, prospectId: 'p-0' },
        { externalId: null, ok: false, outcomeUnknown: true },
        { externalId: null, ok: false, outcomeUnknown: true },
      ],
      succeeded: 1,
      failed: 0,
      recordsSent: 3,
      transportError: null,
      unknownCount: 2,
      aborted: false,
    });
    await upload(TEXT);
    await importAll(3);
    const callout = screen.getByTestId('outcome-unknown');
    expect(callout).toHaveTextContent(/Outcome unknown for 2 records/);
    // G-1 (6): database-level deduplication covers email only - the copy says what a retry does, never "safe".
    expect(callout).toHaveTextContent(/a row with an email address that did land is matched and updated, but a row without one could be added a second time/);
    expect(callout).not.toHaveTextContent(/Retry is safe|idempotent|will not double-import/);
    expect(callout).not.toHaveTextContent(/refused|not sent/i);
    expect(screen.getAllByText('Outcome unknown')).toHaveLength(2);
  });

  it('a retry MERGES into the original results by position; it never replaces them', async () => {
    submitChunks.mockResolvedValueOnce({
      outcomes: [
        { externalId: 'csv:0', ok: true, prospectId: 'p-0' },
        { externalId: 'csv:1', ok: false, rejection: 'duplicate_detection_failed' },
        { externalId: 'csv:2', ok: false, rejection: 'validation_failed' },
      ],
      succeeded: 1,
      failed: 2,
      recordsSent: 3,
      transportError: null,
      unknownCount: 0,
      aborted: false,
    });
    await upload(TEXT);
    await importAll(3);

    // validation_failed is permanent: only ONE record is retryable.
    const retry = screen.getByRole('button', { name: /Retry 1 record$/ });
    submitChunks.mockResolvedValueOnce({
      outcomes: [{ externalId: 'csv:1', ok: true, prospectId: 'p-1' }],
      succeeded: 1,
      failed: 0,
      recordsSent: 1,
      transportError: null,
      unknownCount: 0,
      aborted: false,
    });
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(2));
    expect(submitChunks.mock.calls[1][0].records).toEqual([{ email: 'b@example.com' }]);

    // "Show only failures" starts on (one failure remains): turn it off.
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Show only failures/i })).toBeChecked());
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: /Show only failures/i })); });
    // All three rows are still listed, with their ORIGINAL file rows.
    await waitFor(() => expect(screen.getAllByTestId('result-file-row')).toHaveLength(3));
    const table = screen.getByRole('table');
    const bodyRows = within(table).getAllByRole('row').slice(1);
    expect(bodyRows.map((r) => within(r).getByTestId('result-file-row').textContent)).toEqual(['Row 2', 'Row 4', 'Row 5']);
    expect(within(bodyRows[0]).getByText('Imported')).toBeInTheDocument();
    expect(within(bodyRows[1]).getByText('Imported')).toBeInTheDocument();
    expect(within(bodyRows[2]).getByText('Failed')).toBeInTheDocument();
  });
});

/* ── 4. encoding ─────────────────────────────────────────────────────────── */

describe('4 - a file that is probably not UTF-8', () => {
  it('warns when the decoded text contains U+FFFD', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]));
    await upload(`Email,Full Name\nada@example.com,Jos${String.fromCharCode(0xfffd)}\n`);
    expect(screen.getByTestId('encoding-warning')).toHaveTextContent(/may not be UTF-8; export as UTF-8 CSV/);
  });

  it('control: a clean file has no encoding warning', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]));
    await upload(CONTROL_FILE);
    expect(screen.queryByTestId('encoding-warning')).not.toBeInTheDocument();
  });
});

/* ── 5. availability ─────────────────────────────────────────────────────── */

describe('5 - per-company availability before upload', () => {
  it('not allowed: shows the SERVER message and no file picker', async () => {
    getImportAvailability.mockResolvedValue({ state: 'blocked', reason: 'company_not_enabled', message: 'Ask your admin to turn on imports for Acme.' });
    render(<ImportWizard companyId={COMPANY} />);
    await waitFor(() => expect(screen.getByText('Ask your admin to turn on imports for Acme.')).toBeInTheDocument());
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(getImportAvailability).toHaveBeenCalledWith(COMPANY, expect.anything());
  });

  it('unavailable (503 / network): "temporarily unavailable, try again", never "not enabled"', async () => {
    getImportAvailability.mockResolvedValueOnce({ state: 'unavailable' });
    render(<ImportWizard companyId={COMPANY} />);
    await waitFor(() => expect(screen.getByText(/temporarily unavailable/i)).toBeInTheDocument());
    expect(screen.queryByText(/not enabled/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/not available for this company/i)).not.toBeInTheDocument();
    expect(document.querySelector('input[type="file"]')).toBeNull();

    getImportAvailability.mockResolvedValueOnce({ state: 'allowed' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Try again/i })); });
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  });

  it('a check that REJECTS is unavailable, not allowed', async () => {
    getImportAvailability.mockRejectedValue(new Error('boom'));
    render(<ImportWizard companyId={COMPANY} />);
    await waitFor(() => expect(screen.getByText(/temporarily unavailable/i)).toBeInTheDocument());
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('a later PROSPECT_IMPORT_DISABLED renders the server error text', async () => {
    requestMappingProposal.mockRejectedValue(
      new ImportApiError('Importing was switched off for this company by an administrator.', 'PROSPECT_IMPORT_DISABLED', 404),
    );
    render(<ImportWizard companyId={COMPANY} />);
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
    await act(async () => {
      fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
        target: { files: [fileOf(CONTROL_FILE)] },
      });
    });
    await waitFor(() =>
      expect(screen.getByText('Importing was switched off for this company by an administrator.')).toBeInTheDocument(),
    );
  });
});
