/**
 * @jest-environment jsdom
 *
 * GAP-CSV-01 / A2: the Super Admin "CSV import access" page. Fail-closed UI rules:
 *   - an unreadable state shows "Status could not be read" and offers NO action (never "Not set");
 *   - Suspend needs a reason; Clear is a separate, explicitly confirmed action;
 *   - a failed audit is shown as a warning, never as a clean success;
 *   - the Super Admin Engagement tab links to the page, next to Sales Navigator.
 * #A2 G (2026-12-10):
 *   - B2: the action always targets the company shown; typing a new id drops the loaded state, a late answer for an
 *     earlier id is ignored, and the panel names the company it acts on;
 *   - B1: a change whose answer is not a 2xx (or never arrives) may have been applied: the state is dropped, no action
 *     is offered, and a Load is required (the old "keeps the previous state" test defended the bug);
 *   - N1: a row with a rollout restriction is "Enabled with restrictions", never "Enabled";
 *   - N2: the effective gate answer is shown beside the stored setting.
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const apiFetch = jest.fn();
jest.mock('../../../lib/apiFetch', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('next/head', () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import CsvImportAccessPage from '../../../pages/super-admin/csv-import-access';
import CommunityAiTab from '../../../components/super-admin/tabs/CommunityAiTab';

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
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

  it.each([
    ['a 500 CHANGE_UNCONFIRMED', () => apiFetch.mockResolvedValueOnce(reply(500, { error: 'CHANGE_UNCONFIRMED', message: 'The change may have been applied; reload before acting.' }))],
    ['a 409 STATE_CHANGED', () => apiFetch.mockResolvedValueOnce(reply(409, { error: 'STATE_CHANGED', message: 'This setting was changed by someone else. Reload before acting.' }))],
    ['a network error', () => apiFetch.mockRejectedValueOnce(new Error('offline'))],
  ])('after %s the old state is dropped, no action is offered, and a Load is required (no false success)', async (_l, arrange) => {
    await loadCompany({ companyId: CO, access: { state: 'not_set' } });
    await screen.findByText(/^Not set$/);
    arrange();
    fireEvent.click(screen.getByRole('button', { name: /^grant$/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/reload|load the company again/i));
    expect(screen.queryByText(/^Not set$/)).toBeNull();
    expect(screen.queryByText(/^Enabled$/)).toBeNull();
    for (const name of [/^grant$/i, /^suspend$/i, /^clear$/i]) expect(screen.queryByRole('button', { name })).toBeNull();
    // A fresh Load brings the actions back.
    apiFetch.mockResolvedValueOnce(reply(200, { companyId: CO, access: { state: 'enabled', note: null, changedBy: null, changedAt: null } }));
    fireEvent.click(screen.getByRole('button', { name: /^load$/i }));
    expect(await screen.findByText(/^Enabled$/)).toBeInTheDocument();
  });

  it('B2: typing a different company id drops the loaded state; nothing can act on the old company', async () => {
    await loadCompany({ companyId: CO, access: { state: 'enabled', note: null, changedBy: null, changedAt: null } });
    await screen.findByText(/^Enabled$/);
    fireEvent.change(screen.getByLabelText(/company id/i), { target: { value: OTHER } });
    expect(screen.queryByText(/^Enabled$/)).toBeNull();
    for (const name of [/^grant$/i, /^suspend$/i, /^clear$/i]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(1); // nothing was posted
  });

  it('B2: a late answer for an earlier id is ignored; the panel names the company it acts on', async () => {
    let releaseA: (v: unknown) => void = () => {};
    apiFetch.mockImplementationOnce(() => new Promise((r) => { releaseA = r; }));
    apiFetch.mockResolvedValueOnce(reply(200, { companyId: OTHER, companyName: 'Other Co', access: { state: 'not_set' } }));
    render(<CsvImportAccessPage />);
    const input = screen.getByLabelText(/company id/i);
    fireEvent.change(input, { target: { value: CO } });
    fireEvent.click(screen.getByRole('button', { name: /^load$/i }));
    fireEvent.change(input, { target: { value: OTHER } });
    fireEvent.click(screen.getByRole('button', { name: /^load$/i }));
    await screen.findByText(/^Not set$/);
    await act(async () => { releaseA(reply(200, { companyId: CO, companyName: 'First Co', access: { state: 'enabled', note: null, changedBy: null, changedAt: null } })); });
    expect(screen.getByText(/^Not set$/)).toBeInTheDocument();
    expect(screen.queryByText(/^Enabled$/)).toBeNull();
    const panel = screen.getByTestId('access-panel');
    expect(panel).toHaveTextContent(OTHER);
    expect(panel).toHaveTextContent('Other Co');
    expect(panel).not.toHaveTextContent(CO);
    // The action posts the company shown.
    apiFetch.mockResolvedValueOnce(reply(200, { ok: true, companyId: OTHER, access: { state: 'enabled', note: null, changedBy: null, changedAt: null }, audit: 'recorded' }));
    fireEvent.click(screen.getByRole('button', { name: /^grant$/i }));
    await screen.findByText(/^Enabled$/);
    expect(JSON.parse(apiFetch.mock.calls[2][1].body).companyId).toBe(OTHER);
  });

  it('N1: a row with a rollout restriction is "Enabled with restrictions", never "Enabled"', async () => {
    await loadCompany({ companyId: CO, access: { state: 'restricted', rolloutCohort: 'beta', rolloutPercent: 50, changedBy: null, changedAt: null } });
    expect(await screen.findByText(/^Enabled with restrictions$/)).toBeInTheDocument();
    expect(screen.queryByText(/^Enabled$/)).toBeNull();
    expect(screen.getByTestId('access-panel')).toHaveTextContent(/gate will refuse/i);
    expect(screen.getByRole('button', { name: /^grant$/i })).toBeInTheDocument(); // Grant removes the restriction
  });

  it.each([
    [{ allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout' }, /can import now/i],
    [{ allowed: false, reason: 'ingestion:global_kill_switch_off' }, /cannot import now/i],
    [null, /could not be checked/i],
  ])('N2: the effective gate answer is shown beside the setting (%j)', async (effective, text) => {
    await loadCompany({ companyId: CO, access: { state: 'enabled', note: null, changedBy: null, changedAt: null }, effective });
    await screen.findByText(/^Enabled$/);
    expect(screen.getByTestId('effective-access')).toHaveTextContent(text);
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
