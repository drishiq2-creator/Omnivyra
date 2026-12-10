/**
 * @jest-environment jsdom
 *
 * UAT-23 (2026-12-06): /settings/integrations/sales-navigator is gated and threaded EXACTLY like /prospects/salesnav:
 * default OFF (notFound), the component keyed by the selected company, currentUserId only from the server-resolved
 * user id, the revoke carry-over OUTSIDE the per-company key.
 */
import React from 'react';
import { render } from '@testing-library/react';

const settingsProps: any[] = [];
const keys: string[] = [];
let mockCtx: Record<string, unknown> = {};
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => mockCtx }));
jest.mock('@/components/prospects/salesnav/settings/SalesNavIntegrationSettings', () => ({
  __esModule: true,
  default: (p: any) => {
    settingsProps.push(p);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const R = require('react');
    const [id] = R.useState(() => { keys.push(p.companyId); return p.companyId; });
    return R.createElement('div', { 'data-testid': 'settings', 'data-mounted-for': id });
  },
}));
const carry: any[] = [];
jest.mock('@/components/prospects/salesnav/ExtensionSessionRevokeControls', () => ({
  RevokeResultCarryOver: (p: any) => { carry.push(p); return null; },
}));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pageModule = require('../../../pages/settings/integrations/sales-navigator');
const Page = pageModule.default;

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const USER_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const companies = [{ company_id: COMPANY, name: 'Acme Ltd' }, { company_id: OTHER, name: 'Other Co' }];

beforeEach(() => { settingsProps.length = 0; keys.length = 0; carry.length = 0; });

describe('gate', () => {
  const prev = process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED;
  afterEach(() => { if (prev === undefined) delete process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED; else process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED = prev; });
  it('default OFF -> notFound', async () => {
    delete process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED;
    expect(await pageModule.getServerSideProps({} as never)).toEqual({ notFound: true });
  });
  it('CONTROL: exactly "true" -> the page', async () => {
    process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED = 'true';
    expect(await pageModule.getServerSideProps({} as never)).toEqual({ props: {} });
  });
});

describe('threading', () => {
  it('company, its name, the display-only admin flag and the server-resolved user id', () => {
    mockCtx = { selectedCompanyId: COMPANY, selectedCompanyName: 'Acme Ltd', userName: 'Kim', userRole: 'COMPANY_ADMIN', companies, user: { userId: USER_B, userIdSource: 'server' } };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1]).toMatchObject({ companyId: COMPANY, companyName: 'Acme Ltd', userName: 'Kim', isCompanyAdmin: true, currentUserId: USER_B });
    expect(carry[carry.length - 1].companies).toEqual(companies);
  });
  it.each([['auth_fallback'], ['legacy'], [undefined]])('user id source %s -> currentUserId null', (source) => {
    mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies, user: { userId: USER_B, ...(source ? { userIdSource: source } : {}) } };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1].currentUserId).toBeNull();
    expect(settingsProps[settingsProps.length - 1].isCompanyAdmin).toBe(false);
  });
  it('G B-1 RED-FIRST: a platform SUPER_ADMIN keeps the revoke controls but can NOT accept company agreements; CONTROL: COMPANY_ADMIN can', () => {
    mockCtx = { selectedCompanyId: COMPANY, userRole: 'SUPER_ADMIN', companies, user: { userId: USER_B, userIdSource: 'server' } };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1]).toMatchObject({ isCompanyAdmin: true, canAcceptCompanyAgreements: false });
    mockCtx = { selectedCompanyId: COMPANY, userRole: 'COMPANY_ADMIN', companies, user: { userId: USER_B, userIdSource: 'server' } };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1]).toMatchObject({ isCompanyAdmin: true, canAcceptCompanyAgreements: true });
  });
  it('the legacy super-admin sentinel never sees the admin controls', () => {
    mockCtx = { selectedCompanyId: COMPANY, userRole: 'SUPER_ADMIN', companies, user: { userId: 'legacy_super_admin', userIdSource: 'legacy' } };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1].isCompanyAdmin).toBe(false);
  });
  it('no company selected -> no settings component (never a guessed tenant)', () => {
    mockCtx = { selectedCompanyId: '', userRole: 'USER', companies, user: null };
    const { getByText, queryByTestId } = render(<Page />);
    expect(queryByTestId('settings')).toBeNull();
    expect(getByText(/Select a company first/)).toBeTruthy();
  });
  it('a company switch REMOUNTS the settings (keyed by company); the carry-over stays mounted', () => {
    mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies, user: null };
    const { rerender, getByTestId } = render(<Page />);
    mockCtx = { ...mockCtx, selectedCompanyId: OTHER };
    rerender(<Page />);
    expect(keys).toEqual([COMPANY, OTHER]);
    expect(getByTestId('settings').getAttribute('data-mounted-for')).toBe(OTHER);
  });
  it('company name falls back to the companies list when the context has no selectedCompanyName', () => {
    mockCtx = { selectedCompanyId: OTHER, userRole: 'USER', companies, user: null };
    render(<Page />);
    expect(settingsProps[settingsProps.length - 1].companyName).toBe('Other Co');
  });
});
