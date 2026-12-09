/**
 * @jest-environment jsdom
 *
 * G review C (2026-12-06) - F-1, F-2, F-4, F-6 in the wizard (DOM). Fixtures and
 * module mocks are the same as csvClientWizard.dom.test.tsx.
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


const FLAG_ROWS = (n: number) => [`Email,${Array.from({ length: n }, (_, i) => `F${i}`).join(',')}`,
  `a@x.com,${Array.from({ length: n }, () => 'Y').join(',')}`,
  `b@x.com,${Array.from({ length: n }, () => 'N').join(',')}`].join('\n');

describe('F-1 in the wizard', () => {
  it('two columns mapped to optOut block Continue, naming both; control: separate targets continue', async () => {
    const text = ['Email,Email Opt Out,SMS Opt Out', 'ada@example.com,yes,no'].join('\n');
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Email Opt Out'), unmapped('SMS Opt Out')]),
    );
    await upload(text);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for Email Opt Out'), { target: { value: 'optOut' } });
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for SMS Opt Out'), { target: { value: 'optOut' } });
    });
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/'Email Opt Out' and 'SMS Opt Out' both point at/);

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for Email Opt Out'), { target: { value: 'emailOptOut' } });
    });
    // Owner brief 2026-12-07: a restriction column's meaning is confirmed explicitly, whatever the confidence.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Email Opt Out' })); });
    // Owner brief 2026-12-07: a restriction column's meaning is confirmed explicitly, whatever the confidence.
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of SMS Opt Out' })); });
    await waitFor(() => expect(continueButton()).toBeEnabled());
  });
});

describe('F-2 in the wizard', () => {
  it('a Mailchimp-style Status column refuses the file with no override, even mapped to optOut', async () => {
    const text = ['Email,Status', 'ada@example.com,subscribed', 'grace@navy.mil,unsubscribed', 'lin@x.com,cleaned'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Status')]));
    await upload(text);
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(
      "Column 'Status' contains opt-out statuses (e.g. 'unsubscribed'). Convert it to a yes/no opt-out column, then upload again.",
    );
    expect(screen.queryByRole('checkbox', { name: /not an opt-out/i })).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for Status'), { target: { value: 'optOut' } });
    });
    expect(continueButton()).toBeDisabled();
  });
});

describe('F-4 in the wizard', () => {
  it('an AUTO-mapped yes/no column is never silently applied to a normal field', async () => {
    const text = ['Email,Flag', 'ada@example.com,Y', 'grace@navy.mil,N'].join('\n');
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Flag', 'companyName')]),
    );
    await upload(text);
    expect((screen.getByLabelText('Destination for Flag') as HTMLSelectElement).value).not.toBe('companyName');
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/Column 'Flag' holds yes\/no values/);
  });

  it('a yes/no column the tenant maps to a normal field is still blocked until confirmed', async () => {
    const text = ['Email,Flag', 'ada@example.com,Y', 'grace@navy.mil,N'].join('\n');
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Flag')]));
    await upload(text);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Destination for Flag'), { target: { value: 'fullName' } });
    });
    expect(continueButton()).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: "Column 'Flag' is not an opt-out" }));
    });
    await waitFor(() => expect(continueButton()).toBeEnabled());
  });

  it('control: an auto-mapped ordinary column is still applied', async () => {
    const text = ['Email,Company', 'ada@example.com,Acme', 'grace@navy.mil,Navy'].join('\n');
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Company', 'companyName')]),
    );
    await upload(text);
    expect((screen.getByLabelText('Destination for Company') as HTMLSelectElement).value).toBe('companyName');
    expect(continueButton()).toBeEnabled();
  });
});

describe('F-6 in the wizard', () => {
  it('51 confirmations block Continue with a message; nothing is cut silently', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), ...Array.from({ length: 51 }, (_, i) => unmapped(`F${i}`))]),
    );
    await upload(FLAG_ROWS(51));
    for (let i = 0; i < 51; i += 1) {
      await act(async () => {
        // A direct selector: getByRole over a 50-column table is too slow for the test budget.
        fireEvent.click(document.querySelector(`input[aria-label="Column 'F${i}' is not an opt-out"]`) as HTMLInputElement);
      });
    }
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/51 columns/);
  }, 60_000);

  it('control: 50 confirmations continue and are all sent', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), ...Array.from({ length: 50 }, (_, i) => unmapped(`F${i}`))]),
    );
    await upload(FLAG_ROWS(50));
    for (let i = 0; i < 50; i += 1) {
      await act(async () => {
        // A direct selector: getByRole over a 50-column table is too slow for the test budget.
        fireEvent.click(document.querySelector(`input[aria-label="Column 'F${i}' is not an opt-out"]`) as HTMLInputElement);
      });
    }
    await waitFor(() => expect(continueButton()).toBeEnabled());
    await act(async () => { fireEvent.click(continueButton()); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(1));
    expect(submitChunks.mock.calls[0][0].mapping.notOptOutConfirmations).toHaveLength(50);
  }, 60_000);

  it('a confirmed column name over 200 characters blocks Continue', async () => {
    const long = `F${'x'.repeat(200)}`;
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped(long)]));
    await upload([`Email,${long}`, 'a@x.com,Y', 'b@x.com,N'].join('\n'));
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: `Column '${long}' is not an opt-out` }));
    });
    expect(continueButton()).toBeDisabled();
    expect(screen.getByTestId('opt-out-blocks')).toHaveTextContent(/longer than 200/);
  });
});

describe('C-3 on the results page', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ResultsTable = require('../../../components/prospects/import/ResultsTable').default;
  const base = {
    outcomes: [{ externalId: 'csv:0', ok: true, prospectId: 'p-0' }],
    succeeded: 1, failed: 0, retryableCount: 0, retrying: false, transportError: null,
    aborted: false, profileSaveNote: null, rowNumbers: [2], onRetry: () => undefined, onStartOver: () => undefined,
  };

  it('rows withheld for conflicting opt-out values are listed as "not sent: conflicting opt-out values"', () => {
    render(<ResultsTable {...base} withheldRows={[{ row: 3, reason: 'conflicting_opt_out' }, { row: 7, reason: 'conflicting_opt_out' }]} />);
    expect(screen.getByTestId('withheld-rows')).toHaveTextContent(/2 rows not sent: conflicting opt-out values \(rows 3, 7\)/);
    expect(screen.getByText(/Import finished with problems/)).toBeInTheDocument();
  });

  it('control: with none withheld there is no such line', () => {
    render(<ResultsTable {...base} />);
    expect(screen.queryByTestId('withheld-rows')).not.toBeInTheDocument();
  });
});
