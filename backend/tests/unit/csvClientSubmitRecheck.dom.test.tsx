/**
 * @jest-environment jsdom
 *
 * G review C F-7 (2026-12-06): the import re-checks the opt-out blocks at SUBMIT
 * time. MappingStep is replaced by a stub whose "force" button calls onContinue
 * regardless of canContinue - standing in for a stale or buggy enabled button -
 * so the only thing between a blocked file and the server is handleImport itself.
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
jest.mock('@/components/prospects/import/MappingStep', () => ({
  __esModule: true,
  default: ({ onContinue }: { onContinue: () => void }) =>
    require('react').createElement(
      'div',
      null,
      require('react').createElement('p', null, 'Check the destinations'),
      require('react').createElement('button', { type: 'button', onClick: onContinue }, 'force'),
    ),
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


describe('F-7 - handleImport re-checks at submit time', () => {
  it('a file whose opt-out block is not clear is REFUSED at Import, even if Continue was forced', async () => {
    requestMappingProposal.mockResolvedValue(proposalFor([confident('Email', 'email', 'lowercase_email'), unmapped('Unsubscribe')]));
    await upload(OPT_OUT_FILE.replace('Email,Full Name,Unsubscribe', 'Email,Full Name,Unsubscribe'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'force' })); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import \d+ records?$/ })); });
    expect(submitChunks).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/cannot be imported until/i);
  });

  it('control: a clean file imports through the same forced path', async () => {
    requestMappingProposal.mockResolvedValue(
      proposalFor([confident('Email', 'email', 'lowercase_email'), confident('Full Name', 'fullName')]),
    );
    await upload(CONTROL_FILE);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'force' })); });
    await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Import 2 records$/ })); });
    await waitFor(() => expect(submitChunks).toHaveBeenCalledTimes(1));
  });
});
