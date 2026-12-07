/**
 * @jest-environment jsdom
 *
 * CSV GA (B-2 / B-6) - the wizard over the REAL submitChunks, with only the network (apiFetch) mocked.
 *
 *   401 (IDEMPOTENCY_PRINCIPAL_REQUIRED or any 401): NOT an import failure. The wizard keeps every mapping
 *       decision, confirmation and the parsed file, asks for sign-in, and RESUMES (same run id, so the server's
 *       derived key matches) without re-mapping.
 *   409 IDEMPOTENCY_IN_PROGRESS: shown as "outcome unknown", never "failed"; no automatic re-send.
 *   CONTROL: an ordinary 400 is still shown as a refusal.
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const apiFetch = jest.fn();
const requestMappingProposal = jest.fn();
const getImportAvailability = jest.fn();
let runSeq = 0;

jest.mock('@/lib/apiFetch', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('@/components/prospects/import/importClient', () => {
  class ImportApiError extends Error {
    constructor(message: string, readonly code: string | null, readonly status: number) { super(message); }
    get isGateClosed() { return false; }
    get isProfileStoreUnavailable() { return true; }
  }
  return {
    ImportApiError,
    requestMappingProposal: (...a: unknown[]) => requestMappingProposal(...a),
    approveMappingProfile: async () => { throw new Error('n/a'); },
    getImportAvailability: (...a: unknown[]) => getImportAvailability(...a),
    newRunId: () => { runSeq += 1; return `run-${runSeq}`; },
    mappingApprovalKey: () => 'key',
  };
});
jest.mock('@/components/lead-intelligence/leadIntelligenceClient', () => ({ invalidateLeadIntelligenceReads: jest.fn() }));
jest.mock('swr', () => ({ useSWRConfig: () => ({ mutate: jest.fn() }) }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement('a', { href }, children),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ImportWizard = require('../../../components/prospects/import/ImportWizard').default;

const NL = String.fromCharCode(10);
const ALLOWED = [
  { key: 'email', entity: 'contact', label: 'Email address', description: 'd', dataType: 'email', submittable: true },
  { key: 'jobTitle', entity: 'contact', label: 'Job title', description: 'd', dataType: 'text', submittable: true },
  { key: 'optOut', entity: 'contact', label: 'Opted out (all channels)', description: 'd', dataType: 'text', submittable: true },
];
const row = (sourceField: string, target: string, over: Record<string, unknown> = {}) => ({
  sourceField, status: 'review_required', alternatives: [], reasoning: 'r', requiresTenantApproval: true,
  provenance: 'deterministic', validation: null, model: null,
  candidate: { target, entity: 'contact', score: 0.5, evidence: ['exact_synonym', 'samples_conform'], dataTypeCompatibility: 'compatible', transformation: 'trim' },
  ambiguity: { reason: 'identity_critical', question: 'q', options: [] },
  ...over,
});
const PROPOSAL = {
  version: 'pi-ldb.mapping.1', sourceSchemaFingerprint: 'a'.repeat(64), requiresReview: true, profile: null,
  profileRead: 'none', degraded: [], allowedTargets: ALLOWED, aiAssisted: true,
  proposals: [
    row('Email', 'email'),
    row('Job Title', 'jobTitle', { status: 'high_confidence_suggestion', ambiguity: null, requiresTenantApproval: false }),
    row('Unsubscribe', 'optOut', { ambiguity: { reason: 'contact_restriction', question: 'q', options: [] } }),
  ],
};
const FILE = ['Email,Job Title,Unsubscribe', 'ada@example.com,CTO,yes', 'grace@navy.mil,CFO,no'].join(NL);

const respond = (status: number, json: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
const okFor = (init: { body: string }) => {
  const body = JSON.parse(init.body) as { records: Array<Record<string, unknown>> };
  return respond(200, { succeeded: body.records.length, failed: 0, outcomes: body.records.map((r) => ({ externalId: String(r.email), ok: true, prospectId: `p-${r.email}` })) });
};
const postBodies = () => apiFetch.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body) as { ingestionRunId: string; records: unknown[] });

async function mapAndConfirm() {
  requestMappingProposal.mockResolvedValue(PROPOSAL);
  render(<ImportWizard companyId="00000000-0000-4000-8000-0000000000aa" companyName="Acme" />);
  await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
  await act(async () => {
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [{ name: 'leads.csv', size: FILE.length, type: 'text/csv', text: async () => FILE } as unknown as File] },
    });
  });
  await waitFor(() => expect(screen.getByTestId('mapping-review')).toBeInTheDocument());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Email' })); });
  await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm the meaning of Unsubscribe' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Continue$/ })); });
  await waitFor(() => expect(screen.getByText(/Ready to import/i)).toBeInTheDocument());
}

const importButton = () => screen.getByRole('button', { name: /^Import 2 records$/ });

beforeEach(() => {
  jest.clearAllMocks();
  runSeq = 0;
  getImportAvailability.mockResolvedValue({ state: 'allowed' });
});

describe('401 during the import', () => {
  it.each([
    ['IDEMPOTENCY_PRINCIPAL_REQUIRED', { error: 'Sign in required', code: 'IDEMPOTENCY_PRINCIPAL_REQUIRED' }],
    ['a plain 401', { error: 'Unauthorized' }],
  ])('RED-FIRST: %s -> sign in again, nothing lost, resume with the same run id; never an import failure', async (_l, json) => {
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(401, json));
    await act(async () => { fireEvent.click(importButton()); });

    const notice = await screen.findByTestId('auth-required');
    expect(notice).toHaveTextContent(/sign in again/i);
    expect(notice).toHaveTextContent(/nothing was imported/i);
    expect(screen.queryByText(/Import finished with problems/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed/i)).not.toBeInTheDocument();
    // still on the confirmation step, every decision intact
    expect(screen.getByText(/Ready to import/i)).toBeInTheDocument();
    expect(within(screen.getByTestId('import-file-summary')).getByTestId('summary-file-name')).toHaveTextContent('leads.csv');

    apiFetch.mockImplementation(async (_url: string, init: { body: string }) => okFor(init));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume import' })); });
    await waitFor(() => expect(screen.getByText(/Import complete/i)).toBeInTheDocument());
    const bodies = postBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].ingestionRunId).toBe(bodies[0].ingestionRunId); // same derived key on the server
    expect(bodies[1]).toEqual(bodies[0]);                            // byte-identical resend, mapping kept
    expect(within(screen.getByText('Imported', { selector: 'dt' }).closest('div') as HTMLElement).getByText('2')).toBeInTheDocument();
    // the resumed results still name each FILE row
    expect(screen.getAllByTestId('result-file-row').map((e) => e.textContent)).toEqual(['Row 2', 'Row 3']);
  });

  it('going back to the mapping after a 401 keeps every decision (no re-mapping)', async () => {
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(401, { error: 'Sign in required', code: 'IDEMPOTENCY_PRINCIPAL_REQUIRED' }));
    await act(async () => { fireEvent.click(importButton()); });
    await screen.findByTestId('auth-required');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Change the mapping/ })); });
    expect(screen.getByRole('button', { name: /^Continue$/ })).toBeEnabled();
    expect(screen.getByTestId('decision-Email')).toHaveTextContent('User confirmed');
    expect(screen.getByTestId('decision-Unsubscribe')).toHaveTextContent('User confirmed');
  });
});

describe('409 IDEMPOTENCY_IN_PROGRESS', () => {
  it('RED-FIRST: shown as outcome unknown, never failed, and sent once', async () => {
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(409, { error: 'still running', code: 'IDEMPOTENCY_IN_PROGRESS' }));
    await act(async () => { fireEvent.click(importButton()); });
    await waitFor(() => expect(screen.getByTestId('outcome-unknown')).toBeInTheDocument());
    expect(screen.getByTestId('outcome-unknown')).toHaveTextContent('Outcome unknown for 2 records');
    expect(within(screen.getByText('Failed', { selector: 'dt' }).closest('div') as HTMLElement).getByText('0')).toBeInTheDocument();
    expect(screen.queryByText(/still running \(IDEMPOTENCY_IN_PROGRESS\)/)).not.toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});

describe('G-1 (6): after a 409 IDEMPOTENCY_IN_PROGRESS, Retry is not offered as always safe', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('RED-FIRST: Retry is held with the reason shown, the copy never claims "safe (idempotent)", and Retry returns after the hold', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(409, { error: 'still running', code: 'IDEMPOTENCY_IN_PROGRESS' }));
    await act(async () => { fireEvent.click(importButton()); });
    await waitFor(() => expect(screen.getByTestId('outcome-unknown')).toBeInTheDocument());

    const retry = screen.getByRole('button', { name: /^Retry 2 records$/ });
    expect(retry).toBeDisabled();
    expect(screen.getByTestId('retry-hold')).toHaveTextContent(/still being imported/);
    expect(screen.getByTestId('retry-hold')).toHaveTextContent(/Retry is paused for 45 more seconds/);
    // database-level deduplication covers email only: nothing may promise a safe, never-duplicating retry
    expect(document.body).not.toHaveTextContent(/Retry is safe|idempotent|will not double-import|Retrying is safe/i);

    await act(async () => { jest.advanceTimersByTime(46_000); });
    expect(screen.queryByTestId('retry-hold')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Retry 2 records$/ })).toBeEnabled();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a lost answer (5xx) is not held - Retry is enabled at once', async () => {
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(502, { error: 'bad gateway' }));
    await act(async () => { fireEvent.click(importButton()); });
    await waitFor(() => expect(screen.getByTestId('outcome-unknown')).toBeInTheDocument());
    expect(screen.queryByTestId('retry-hold')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Retry 2 records$/ })).toBeEnabled();
  });
});

describe('CONTROL: an ordinary refusal', () => {
  it('a 400 is still a refusal, not a sign-in request', async () => {
    await mapAndConfirm();
    apiFetch.mockResolvedValueOnce(respond(400, { error: 'records must be an array' }));
    await act(async () => { fireEvent.click(importButton()); });
    await waitFor(() => expect(screen.getByText(/Import finished with problems/i)).toBeInTheDocument());
    expect(screen.getByText(/records must be an array/)).toBeInTheDocument();
    expect(screen.queryByTestId('auth-required')).not.toBeInTheDocument();
  });
});
