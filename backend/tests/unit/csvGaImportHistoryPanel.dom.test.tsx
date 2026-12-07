/**
 * @jest-environment jsdom
 *
 * CSV GA §12 — the minimal import history view: a read failure is never shown as "no imports", unknown counts are
 * shown as Unknown (not 0), and status is written in words (not colour alone).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn() }));

import ImportHistoryPanel from '../../../components/prospects/import/history/ImportHistoryPanel';
import type { CsvImportHistoryEntryView } from '../../../components/prospects/import/history/importHistoryClient';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const entry = (over: Partial<CsvImportHistoryEntryView> = {}): CsvImportHistoryEntryView => ({
  batchRef: 'run-1', fileName: 'Q4 leads.csv', companyId: ORG,
  importedBy: { userId: 'u1', name: 'Ana Admin', email: 'ana@a.test' },
  importedAt: '2026-12-07T10:00:00.000Z', lastRecordedAt: '2026-12-07T10:00:05.000Z',
  total: 10, succeeded: 9, failed: 1, created: 6, matched: 3, rejected: 1, duplicatesParked: 2, recordsWithSuppression: 1,
  status: 'completed_with_rejections', attempts: 1, ...over,
});

it('renders a recorded import with file name, importer, counts and a WORDED status', async () => {
  render(<ImportHistoryPanel companyId={ORG} load={async () => ({ state: 'ok', data: { entries: [entry()], truncated: false, actorNamesUnavailable: false } })} />);
  expect(await screen.findByText('Q4 leads.csv')).toBeInTheDocument();
  expect(screen.getByText('Ana Admin')).toBeInTheDocument();
  expect(screen.getByText('Completed with rejected rows')).toBeInTheDocument();
  expect(screen.getByRole('table', { name: 'CSV import history' })).toBeInTheDocument();
});

it('a retried file says so: the counts are from the latest attempt', async () => {
  render(<ImportHistoryPanel companyId={ORG} load={async () => ({ state: 'ok', data: { entries: [entry({ attempts: 3 })], truncated: false, actorNamesUnavailable: false } })} />);
  expect(await screen.findByText('3 attempts; counts are from the latest')).toBeInTheDocument();
});

it('a read failure is an alert that says it is NOT an empty history', async () => {
  render(<ImportHistoryPanel companyId={ORG} load={async () => ({ state: 'unavailable' })} />);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('could not be loaded');
  expect(alert).toHaveTextContent('does not mean there are no imports');
  expect(screen.queryByText(/No CSV imports have been recorded/)).toBeNull();
});

it('CONTROL: a genuinely empty history says so', async () => {
  render(<ImportHistoryPanel companyId={ORG} load={async () => ({ state: 'ok', data: { entries: [], truncated: false, actorNamesUnavailable: false } })} />);
  expect(await screen.findByText(/No CSV imports have been recorded/)).toBeInTheDocument();
});

it('unknown counts and a missing file name are shown as unknown, never as 0 / blank', async () => {
  render(<ImportHistoryPanel companyId={ORG} load={async () => ({ state: 'ok', data: {
    entries: [entry({ fileName: null, created: null, matched: null, rejected: null, duplicatesParked: null, recordsWithSuppression: null, status: 'completed' })],
    truncated: false, actorNamesUnavailable: false,
  } })} />);
  await waitFor(() => expect(screen.getByText('File name not recorded')).toBeInTheDocument());
  expect(screen.getAllByText('Unknown')).toHaveLength(5);
});
