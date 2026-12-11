/**
 * @jest-environment jsdom
 *
 * GAP-CSV-04 (2026-12-09): the CSV import history (brief §12) had an API and a panel, but no page mounted the panel,
 * so a company could never see its imports. The import page now shows it for the selected company, under the SAME
 * server answer that shows the import links (useImportLinksVisible): a user who may not import sees no history
 * section (never a refusal box), and nothing is fetched before a company is selected.
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';

let company: { selectedCompanyId: string | null; selectedCompanyName: string | null } = { selectedCompanyId: null, selectedCompanyName: null };
let visible = false;
const visibleCalls: Array<string | null | undefined> = [];

jest.mock('../../../components/CompanyContext', () => ({ useCompanyContext: () => company }));
jest.mock('../../../components/prospects/import/ImportWizard', () => ({
  __esModule: true,
  default: ({ companyId }: { companyId: string }) => <div data-testid="wizard-stub">{companyId}</div>,
}));
jest.mock('../../../components/prospects/import/useImportAvailability', () => ({
  useImportLinksVisible: (id: string | null | undefined) => { visibleCalls.push(id); return visible; },
}));
jest.mock('../../../components/prospects/import/history/ImportHistoryPanel', () => ({
  __esModule: true,
  default: ({ companyId }: { companyId: string }) => <div data-testid="history-stub">{companyId}</div>,
}));

import ProspectImportPage from '../../../pages/prospects/import';

beforeEach(() => { visibleCalls.length = 0; });

describe('CSV import page — import history is reachable', () => {
  it('shows the history panel for the selected company when import is available to this user', () => {
    company = { selectedCompanyId: 'co-1', selectedCompanyName: 'Acme' };
    visible = true;
    render(<ProspectImportPage />);
    expect(screen.getByTestId('history-stub')).toHaveTextContent('co-1');
    expect(screen.getByRole('heading', { name: /import history/i })).toBeInTheDocument();
    expect(visibleCalls).toContain('co-1');
  });

  it('shows NO history section when the server does not allow this user to import (no refusal box)', () => {
    company = { selectedCompanyId: 'co-1', selectedCompanyName: 'Acme' };
    visible = false;
    render(<ProspectImportPage />);
    expect(screen.queryByTestId('history-stub')).toBeNull();
    expect(screen.queryByRole('heading', { name: /import history/i })).toBeNull();
  });

  it('shows NO history before a company is selected', () => {
    company = { selectedCompanyId: null, selectedCompanyName: null };
    visible = true;
    render(<ProspectImportPage />);
    expect(screen.queryByTestId('history-stub')).toBeNull();
  });
});
