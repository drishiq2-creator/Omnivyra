/**
 * @jest-environment jsdom
 *
 * Gap (a) UI: the Company Admin's per-account allocation control on the Sales Navigator page. Shown ONLY to company
 * admins (the page's display-only role; the server re-checks with resolveAllowanceActor). It lists each linked account
 * with its state, allocation, today's use and allowance, and the company cap / entitlement / policy max; an allocation
 * or a suspension is POSTed to /api/salesnav/allocation. The numbers are the server's; nothing is computed here.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavAllocationPanel } = require('../../../components/prospects/salesnav/allocation/SalesNavAllocationPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const K1 = 'acct_00000000000000000000aaa1';
const K2 = 'acct_00000000000000000000aaa2';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const VIEW = {
  company: { cap: 300, usedToday: 27, entitlementDaily: 300, policyMax: 200, policyDefault: 150 },
  accounts: [
    { accountKey: K1, label: 'LinkedIn account ending 0001', state: 'verified', dailyAllocation: 120, suspended: false, allowance: 120, usedToday: 20, refusal: null },
    { accountKey: K2, label: 'LinkedIn account ending 0002', state: 'unverified', dailyAllocation: null, suspended: true, allowance: 0, usedToday: 7, refusal: 'account_suspended' },
  ],
};
beforeEach(() => mockApiFetch.mockReset());
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Show account allocations' }));

it('HIDDEN for a non-admin: renders nothing and calls nothing', () => {
  const { container } = render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin={false} />);
  expect(container).toBeEmptyDOMElement();
  expect(mockApiFetch).not.toHaveBeenCalled();
});

it('CONTROL (admin): on expand, lists each account (allocation, today\'s use, allowance, state) and the company cap', async () => {
  mockApiFetch.mockResolvedValueOnce(json(200, VIEW));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  expect(mockApiFetch).not.toHaveBeenCalled();                     // nothing loads until the admin asks
  open();
  const company = await screen.findByTestId('allocation-company');
  expect(mockApiFetch).toHaveBeenCalledWith(`/api/salesnav/allocation?companyId=${COMPANY}`, undefined);
  expect(company).toHaveTextContent('Company cap today: 300 (27 used)');
  expect(company).toHaveTextContent('Entitlement: 300 per day');
  expect(company).toHaveTextContent('Policy: default 150, max 200 per account');
  const row = screen.getByTestId(`allocation-row-${K1}`);
  expect(row).toHaveTextContent('LinkedIn account ending 0001');
  expect(row).toHaveTextContent('verified');
  expect(row).toHaveTextContent('20 of 120 used today');
  expect(within(row).getByLabelText('Daily allocation')).toHaveValue(120);
  const suspended = screen.getByTestId(`allocation-row-${K2}`);
  expect(suspended).toHaveTextContent('Suspended');
  expect(suspended).toHaveTextContent('0 today: suspended by your company');
});

it('G-REL-1: the 060 refusal attestation_agreement_lapsed has a plain label (never the raw word); control: an existing label', async () => {
  const K3 = 'acct_00000000000000000000aaa3';
  mockApiFetch.mockResolvedValueOnce(json(200, { ...VIEW, accounts: [...VIEW.accounts,
    { accountKey: K3, label: 'LinkedIn account ending 0003', state: 'verified', dailyAllocation: null, suspended: false, allowance: 0, usedToday: 0, refusal: 'attestation_agreement_lapsed' }] }));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const lapsed = await screen.findByTestId(`allocation-row-${K3}`);
  expect(lapsed).toHaveTextContent("0 today: Seat attestation paused: the company's Sales Navigator agreement must be accepted again.");
  expect(lapsed).not.toHaveTextContent('attestation_agreement_lapsed');
  expect(screen.getByTestId(`allocation-row-${K2}`)).toHaveTextContent('0 today: suspended by your company');   // control
});

it('G F1 on §3: attestation_wording_changed has a plain label naming the remedy (renew the attestation)', async () => {
  const K5 = 'acct_00000000000000000000aaa5';
  mockApiFetch.mockResolvedValueOnce(json(200, { ...VIEW, accounts: [...VIEW.accounts,
    { accountKey: K5, label: 'LinkedIn account ending 0005', state: 'verified', dailyAllocation: null, suspended: false, allowance: 0, usedToday: 0, refusal: 'attestation_wording_changed' }] }));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const row = await screen.findByTestId(`allocation-row-${K5}`);
  expect(row).toHaveTextContent('0 today: Seat attestation paused: the attestation wording changed. Renew the attestation in Team seats.');
  expect(row).not.toHaveTextContent('attestation_wording_changed');
});

it('owner §7: attestation_newer_acceptance_live has a plain label naming the recovery (never the raw word)', async () => {
  const K4 = 'acct_00000000000000000000aaa4';
  mockApiFetch.mockResolvedValueOnce(json(200, { ...VIEW, accounts: [...VIEW.accounts,
    { accountKey: K4, label: 'LinkedIn account ending 0004', state: 'verified', dailyAllocation: null, suspended: false, allowance: 0, usedToday: 0, refusal: 'attestation_newer_acceptance_live' }] }));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const row = await screen.findByTestId(`allocation-row-${K4}`);
  expect(row).toHaveTextContent('0 today: Seat attestation not counted: a newer acceptance of the Sales Navigator agreement is on record. Withdraw the current acceptance, accept the agreement again, then record the attestation again.');
  expect(row).not.toHaveTextContent('attestation_newer_acceptance_live');
});

it('saving POSTs { companyId, memberId, dailyAllocation } and re-reads; an empty field resets to the policy default (null)', async () => {
  mockApiFetch.mockResolvedValueOnce(json(200, VIEW)).mockResolvedValueOnce(json(200, { ok: true })).mockResolvedValueOnce(json(200, VIEW))
    .mockResolvedValueOnce(json(200, { ok: true })).mockResolvedValueOnce(json(200, VIEW));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const row = await screen.findByTestId(`allocation-row-${K1}`);
  fireEvent.change(within(row).getByLabelText('Daily allocation'), { target: { value: '90' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(3));
  // G review: the company in the QUERY (the tenant source) and the account by its opaque key
  expect(mockApiFetch.mock.calls[1][0]).toBe(`/api/salesnav/allocation?companyId=${COMPANY}`);
  expect(JSON.parse(mockApiFetch.mock.calls[1][1].body)).toEqual({ companyId: COMPANY, accountKey: K1, dailyAllocation: 90 });
  const row2 = await screen.findByTestId(`allocation-row-${K1}`);
  fireEvent.change(within(row2).getByLabelText('Daily allocation'), { target: { value: '' } });
  fireEvent.click(within(row2).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(5));
  expect(JSON.parse(mockApiFetch.mock.calls[3][1].body)).toEqual({ companyId: COMPANY, accountKey: K1, dailyAllocation: null });
});

it('suspend / resume POSTs { suspended }', async () => {
  mockApiFetch.mockResolvedValueOnce(json(200, VIEW)).mockResolvedValueOnce(json(200, { ok: true })).mockResolvedValueOnce(json(200, VIEW));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const row = await screen.findByTestId(`allocation-row-${K1}`);
  fireEvent.click(within(row).getByRole('button', { name: 'Suspend' }));
  await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(mockApiFetch.mock.calls[1][1].body)).toEqual({ companyId: COMPANY, accountKey: K1, suspended: true });
});

it('a refused save says why (bounds), and the list is re-read', async () => {
  mockApiFetch.mockResolvedValueOnce(json(200, VIEW)).mockResolvedValueOnce(json(400, { error: 'OUT_OF_BOUNDS' })).mockResolvedValueOnce(json(200, VIEW));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const row = await screen.findByTestId(`allocation-row-${K1}`);
  fireEvent.change(within(row).getByLabelText('Daily allocation'), { target: { value: '500' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('above the policy maximum or the company entitlement');
});

it('the server refusing the role (403) says so; a failed read is "couldn\'t load", never an empty list', async () => {
  mockApiFetch.mockResolvedValueOnce(json(403, { error: 'ALLOWANCE_ADMIN_REQUIRED' }));
  const { unmount } = render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Only a company administrator');
  unmount();
  mockApiFetch.mockResolvedValueOnce(json(503, { error: 'UNREADABLE' }));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent("couldn't load");
  expect(screen.queryByText('No Sales Navigator accounts are linked')).toBeNull();
});

it('UAT-21/22: no "unknown" - no linked accounts says why the company allowance is 0; an unreadable figure says "temporarily unavailable"; control: numbers', async () => {
  mockApiFetch.mockResolvedValueOnce(json(200, { company: { ...VIEW.company, cap: null, usedToday: null }, accounts: [] }));
  const { unmount } = render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const company = await screen.findByTestId('allocation-company');
  expect(company).toHaveTextContent('Company allowance today: 0 (no eligible linked accounts)');
  expect(company).not.toHaveTextContent(/unknown/i);
  unmount();
  mockApiFetch.mockResolvedValueOnce(json(200, { company: { ...VIEW.company, cap: null, usedToday: null },
    accounts: [{ ...VIEW.accounts[0], allowance: null, usedToday: null }, { ...VIEW.accounts[0], accountKey: K2, usedToday: null }] }));
  render(<SalesNavAllocationPanel companyId={COMPANY} isCompanyAdmin />);
  open();
  const c2 = await screen.findByTestId('allocation-company');
  expect(c2).toHaveTextContent('Company allowance today: temporarily unavailable');
  expect(screen.getByTestId(`allocation-row-${K1}`)).toHaveTextContent("today's figures temporarily unavailable");
  expect(screen.getByTestId(`allocation-row-${K2}`)).toHaveTextContent('temporarily unavailable of 120 used today');
  expect(screen.getByTestId('allocation-panel')).not.toHaveTextContent(/unknown/i);
});
