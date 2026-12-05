/**
 * @jest-environment jsdom
 *
 * CT B/D/E gap E-2 (2026-12-05): the /prospects/salesnav route passes the signed-in Omnivyra user's id to
 * SalesNavExtract, so the checklist and the readiness panel can tell a session of ANOTHER user of the same company
 * from this user's own (snUserSwitchStaleAssociation.dom.test.tsx pins what they do with it).
 */
import React from 'react';
import { render } from '@testing-library/react';

const extractProps: any[] = [];
let mockCtx: Record<string, unknown> = {};
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => mockCtx }));
jest.mock('@/components/prospects/salesnav/SalesNavExtract', () => ({
  __esModule: true, default: (p: unknown) => { extractProps.push(p); return null; },
}));
jest.mock('@/components/prospects/salesnav/ExtensionSessionRevokeControls', () => ({ RevokeResultCarryOver: () => null }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtractPage } = require('../../../pages/prospects/salesnav');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER_B = 'bbbbbbbb-0000-4000-8000-00000000000b';

beforeEach(() => { extractProps.length = 0; });

it('the signed-in user id reaches SalesNavExtract as currentUserId', () => {
  mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies: [], user: { userId: USER_B } };
  render(<SalesNavExtractPage />);
  expect(extractProps[extractProps.length - 1]).toMatchObject({ companyId: COMPANY, currentUserId: USER_B });
});

it('no user yet -> currentUserId null (never a made-up id)', () => {
  mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies: [], user: null };
  render(<SalesNavExtractPage />);
  expect(extractProps[extractProps.length - 1].currentUserId).toBeNull();
});
