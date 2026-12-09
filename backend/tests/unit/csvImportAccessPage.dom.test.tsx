/**
 * @jest-environment jsdom
 *
 * GAP-CSV-01 / A2: the Super Admin "CSV import access" page. Fail-closed UI rules:
 *   - an unreadable state shows "Status could not be read" and offers NO action (never "Not set");
 *   - Suspend needs a reason; Clear is a separate, explicitly confirmed action;
 *   - a failed audit is shown as a warning, never as a clean success;
 *   - the Super Admin Engagement tab links to the page, next to Sales Navigator.
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const apiFetch = jest.fn();
jest.mock('../../../lib/apiFetch', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('next/head', () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import CsvImportAccessPage from '../../../pages/super-admin/csv-import-access';
import CommunityAiTab from '../../../components/super-admin/tabs/CommunityAiTab';

const CO = '11111111-1111-4111-8111-111111111111';
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

async function loadCompany(getBody: unknown, status = 200) {
  apiFetch.mockResolvedValueOnce(reply(status, getBody));
  render(<CsvImportAccessPage />);
  fireEvent.change(screen.getByLabelText(/company id/i), { target: { value: CO } });
  fireEvent.click(screen.getByRole('button', { name: /^load$/i }));
}

beforeEach(() => apiFetch.mockReset());

describe('CSV import access page', () => {
  it('shows each state the server reports', async () => {
    await loadCompany({ companyId: CO, access: { state: 'suspended', reason: 'Unpaid invoice', changedBy: 'sa-0', changedAt: '2026-12-01T00:00:00.000Z' } });
    expect(await screen.findByText(/^Suspended$/)).toBeInTheDocument();
    expect(screen.getByText(/Unpaid invoice/)).toBeInTheDocument();
    expect(apiFetch.mock.calls[0][0]).toBe(`/api/super-admin/prospect-import-access?companyId=${CO}`);
  });

  it('an unreadable state says so and offers NO action (never "Not set")', async () => {
    await loadCompany({ error: 'ACCESS_STATUS_UNREADABLE' }, 503);
    expect(await screen.findByText(/Status could not be read/i)).toBeInTheDocument();
    expect(screen.queryByText(/Not set/i)).toBeNull();
    for (const name of [/^grant$/i, /^suspend$/i, /^clear$/i]) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('Grant posts grant and shows the state read back', async () => {
    await loadCompany({ companyId: CO, access: { state: 'not_set' } });
    await screen.findByText(/^Not set$/);
    apiFetch.mockResolvedValueOnce(reply(200, { ok: true, access: { state: 'enabled', note: null, changedBy: 'sa-1', changedAt: null }, audit: 'recorded' }));
    fireEvent.click(screen.getByRole('button', { name: /^grant$/i }));
    expect(await screen.findByText(/^Enabled$/)).toBeInTheDocument();
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ companyId: CO, action: 'grant' });
  });

  it('Suspend stays disabled until a reason is typed, and sends that reason', async () => {
    await loadCompany({ companyId: CO, access: { state: 'enabled', note: null, changedBy: null, changedAt: null } });
    await screen.findByText(/^Enabled$/);
    const suspend = screen.getByRole('button', { name: /^suspend$/i });
    expect(suspend).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/reason for suspending/i), { target: { value: '   ' } });
    expect(suspend).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/reason for suspending/i), { target: { value: 'Unpaid invoice' } });
    expect(suspend).toBeEnabled();
    apiFetch.mockResolvedValueOnce(reply(200, { ok: true, access: { state: 'suspended', reason: 'Unpaid invoice', changedBy: 'sa-1', changedAt: null }, audit: 'recorded' }));
    fireEvent.click(suspend);
    await screen.findByText(/^Suspended$/);
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ companyId: CO, action: 'suspend', reason: 'Unpaid invoice' });
  });

  it('Clear is a separate confirmed step: the first click only asks; Cancel sends nothing', async () => {
    await loadCompany({ companyId: CO, access: { state: 'suspended', reason: 'x', changedBy: null, changedAt: null } });
    await screen.findByText(/^Suspended$/);
    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }));
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/remove this company's own setting/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(apiFetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }));
    apiFetch.mockResolvedValueOnce(reply(200, { ok: true, access: { state: 'not_set' }, audit: 'recorded' }));
    fireEvent.click(screen.getByRole('button', { name: /^yes, clear$/i }));
    await screen.findByText(/^Not set$/);
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ companyId: CO, action: 'clear', confirm: true });
  });

  it('a failed audit is shown as a warning next to the saved state', async () => {
    await loadCompany({ companyId: CO, access: { state: 'not_set' } });
    await screen.findByText(/^Not set$/);
    apiFetch.mockResolvedValueOnce(reply(200, { ok: true, access: { state: 'enabled', note: null, changedBy: null, changedAt: null }, audit: 'failed' }));
    fireEvent.click(screen.getByRole('button', { name: /^grant$/i }));
    await screen.findByText(/^Enabled$/);
    expect(screen.getByRole('alert')).toHaveTextContent(/audit record could not be written/i);
  });

  it('a failed change shows the server error and keeps the previous state; no false success', async () => {
    await loadCompany({ companyId: CO, access: { state: 'not_set' } });
    await screen.findByText(/^Not set$/);
    apiFetch.mockResolvedValueOnce(reply(500, { error: 'WRITE_FAILED', message: 'The change could not be saved.' }));
    fireEvent.click(screen.getByRole('button', { name: /^grant$/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not be saved/i));
    expect(screen.getByText(/^Not set$/)).toBeInTheDocument();
  });
});

describe('Super Admin Engagement tab', () => {
  it('links to the CSV import access page next to Sales Navigator', () => {
    render(<CommunityAiTab communityPolicy={null} defaultPolicy={{ execution_enabled: true } as never}
      communityMetrics={null} communityPolicyUpdatedBy={null} isSavingPolicy={false} openPolicyConfirm={() => {}} />);
    expect(screen.getByRole('link', { name: /csv import access/i })).toHaveAttribute('href', '/super-admin/csv-import-access');
    expect(screen.getByRole('link', { name: /sales navigator seats and allowance/i })).toBeInTheDocument();
  });
});
