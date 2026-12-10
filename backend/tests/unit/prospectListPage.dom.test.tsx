/**
 * @jest-environment jsdom
 *
 * WS-10 — Prospect list page DOM tests.
 *
 * Follows the repository's existing `.dom.test.tsx` convention: RTL scoped to one
 * surface, opting into jsdom via the pragma above.
 *
 * The load-bearing assertions are the ones a careless list page would fail:
 * an unscored prospect must not render as "0", a malformed payload must not
 * render as "no prospects", and every row must resolve to the canonical
 * `/prospects/[id]` detail route rather than a re-invented one.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
let mockCompanyId = 'company-1';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string) => mockApiFetch(u) }));
jest.mock('@/components/CompanyContext', () => ({
  useCompanyContext: () => ({ selectedCompanyId: mockCompanyId }),
}));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ProspectListPage = require('../../../pages/prospects/index').default;

/** Fresh, isolated SWR cache per render so mocked data never bleeds across tests. */
const withSwr = (ui: React.ReactElement) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>
);

const row = (over: Record<string, unknown> = {}) => ({
  prospectId: 'p-1',
  personId: 'person-1',
  source: 'crm',
  externalLeadKey: 'CRM-123',
  createdAt: '2026-09-01T10:00:00.000Z',
  qualificationScore: 0,
  scored: false,
  ...over,
});

const result = (rows: unknown[]) => ({
  version: 'ws10.1',
  organizationId: 'company-1',
  rows,
  page: { limit: 50, offset: 0, returned: rows.length },
});

// URL-aware: the page also mounts the R3 import review panel, which reads its
// own endpoint. It gets an empty review list unless a test says otherwise.
let mockImportAvailability: { status: number; body: unknown } = { status: 200, body: { allowed: true, reason: 'enabled', message: '' } };
const respond = (body: unknown) => mockApiFetch.mockImplementation(async (u: string) => (
  String(u).startsWith('/api/prospect-sources/review-items')
    ? { ok: true, json: async () => ({ items: [], queue: { pendingRows: 0, oldestCreatedAt: null } }) }
    : String(u).startsWith('/api/lead-ingestion/csv')
      ? { ok: mockImportAvailability.status === 200, status: mockImportAvailability.status, json: async () => mockImportAvailability.body }
      : { json: async () => body }
));

beforeEach(() => {
  mockApiFetch.mockReset();
  mockCompanyId = 'company-1';
  mockImportAvailability = { status: 200, body: { allowed: true, reason: 'enabled', message: '' } };
});

describe('A — prospects render from the API response', () => {
  it('renders a row per prospect returned', async () => {
    respond(result([row(), row({ prospectId: 'p-2', externalLeadKey: 'CRM-456' })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('CRM-123')).toBeInTheDocument());
    expect(screen.getByText('CRM-456')).toBeInTheDocument();
  });

  it('requests the tenant-scoped endpoint with the selected company', async () => {
    respond(result([row()]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled());
    expect(mockApiFetch.mock.calls.map((c) => c[0])).toContain('/api/prospects?companyId=company-1');
  });

  it('renders only fields the API actually returns', async () => {
    respond(result([row()]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('CRM-123')).toBeInTheDocument());
    expect(screen.getByText('crm')).toBeInTheDocument();
  });
});

describe('B — a prospect resolves to /prospects/[id]', () => {
  it('links each row to the canonical detail route', async () => {
    respond(result([row()]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('CRM-123')).toBeInTheDocument());
    expect(screen.getByText('CRM-123').closest('a')).toHaveAttribute('href', '/prospects/p-1');
  });

  it('encodes ids that are not URL-safe', async () => {
    respond(result([row({ prospectId: 'p/1', externalLeadKey: null })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('p/1')).toBeInTheDocument());
    expect(screen.getByText('p/1').closest('a')).toHaveAttribute('href', '/prospects/p%2F1');
  });
});

describe('C — empty state', () => {
  it('an empty list says there are none, and is not an error', async () => {
    respond(result([]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('No prospects yet')).toBeInTheDocument());
    expect(screen.queryByText(/unavailable/i)).not.toBeInTheDocument();
  });

  // c6 2026-11-20 (b3 ruling 2): the import link appears only when the default-OFF UI flag is on.
  it('DEFAULT: no import link (the import page does not exist while the flag is off)', async () => {
    delete process.env.NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED;
    respond(result([]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('No prospects yet')).toBeInTheDocument());
    expect(screen.queryByText('Import prospects from a file')).not.toBeInTheDocument();
  });

  it('control: with the flag on, the empty state links to the import page', async () => {
    process.env.NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED = 'true';
    try {
      respond(result([]));
      render(withSwr(<ProspectListPage />));
      await waitFor(() => expect(screen.getByText('Import prospects from a file')).toBeInTheDocument());
      expect(screen.getByText('Import prospects from a file').closest('a')).toHaveAttribute('href', '/prospects/import');
    } finally {
      delete process.env.NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED;
    }
  });

  // CSV-client 5: the switch alone is not enough - the company must be allowed.
  it.each([
    ['not allowed for this company', { status: 200, body: { allowed: false, reason: 'company_not_enabled', message: 'Not for this company.' } }],
    ['status check unavailable (503)', { status: 503, body: { code: 'IMPORT_STATUS_UNAVAILABLE' } }],
  ])('with the flag on but %s, no import link is shown', async (_label, availability) => {
    process.env.NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED = 'true';
    mockImportAvailability = availability;
    try {
      respond(result([]));
      render(withSwr(<ProspectListPage />));
      await waitFor(() => expect(screen.getByText('No prospects yet')).toBeInTheDocument());
      await waitFor(() => expect(mockApiFetch.mock.calls.some(([u]) => String(u).startsWith('/api/lead-ingestion/csv?company_id=company-1'))).toBe(true));
      // let the availability promise settle
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByText('Import prospects from a file')).not.toBeInTheDocument();
      expect(screen.queryByTestId('prospects-import-link')).not.toBeInTheDocument();
    } finally {
      delete process.env.NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED;
    }
  });
});

describe('D — failure states', () => {
  it('an API failure reports unavailable, never an empty list', async () => {
    mockApiFetch.mockRejectedValue(new Error('503 prospect_repository_unavailable'));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText(/Prospects are unavailable/i)).toBeInTheDocument());
    expect(screen.queryByText('No prospects yet')).not.toBeInTheDocument();
  });

  it('CRITICAL: a malformed payload is unavailable, not "no prospects"', async () => {
    respond({ version: 'ws10.1', organizationId: 'company-1' });
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText(/Prospects are unavailable/i)).toBeInTheDocument());
    expect(screen.queryByText('No prospects yet')).not.toBeInTheDocument();
  });

  it('no company selected reads nothing and asks for one', async () => {
    mockCompanyId = '';
    render(withSwr(<ProspectListPage />));
    expect(screen.getByText(/Select a company/i)).toBeInTheDocument();
    expect(mockApiFetch).not.toHaveBeenCalled();
  });
});

describe('E — evidence discipline', () => {
  it('CRITICAL: an unscored prospect reads "Not scored", never 0', async () => {
    respond(result([row({ qualificationScore: 0, scored: false })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('Not scored')).toBeInTheDocument());
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('a scored prospect shows its measured score verbatim', async () => {
    respond(result([row({ qualificationScore: 72, scored: true })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('72')).toBeInTheDocument());
    expect(screen.queryByText('Not scored')).not.toBeInTheDocument();
  });

  it('a null source renders an em dash, not a blank cell', async () => {
    respond(result([row({ source: null })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('CRM-123')).toBeInTheDocument());
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('an unparseable createdAt renders an em dash, never "Invalid Date"', async () => {
    respond(result([row({ createdAt: 'not-a-date' })]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('CRM-123')).toBeInTheDocument());
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('preserves API order — it does not re-rank', async () => {
    respond(result([
      row({ prospectId: 'p-a', externalLeadKey: 'AAA', qualificationScore: 10, scored: true }),
      row({ prospectId: 'p-b', externalLeadKey: 'BBB', qualificationScore: 90, scored: true }),
    ]));
    render(withSwr(<ProspectListPage />));
    await waitFor(() => expect(screen.getByText('AAA')).toBeInTheDocument());
    const body = document.body.textContent ?? '';
    expect(body.indexOf('AAA')).toBeLessThan(body.indexOf('BBB'));
  });
});
