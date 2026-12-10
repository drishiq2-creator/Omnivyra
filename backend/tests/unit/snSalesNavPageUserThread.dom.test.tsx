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

it('the signed-in user id reaches SalesNavExtract as currentUserId (the server-resolved users.id)', () => {
  mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies: [], user: { userId: USER_B, userIdSource: 'server' } };
  render(<SalesNavExtractPage />);
  expect(extractProps[extractProps.length - 1]).toMatchObject({ companyId: COMPANY, currentUserId: USER_B });
});

it('no user yet -> currentUserId null (never a made-up id)', () => {
  mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies: [], user: null };
  render(<SalesNavExtractPage />);
  expect(extractProps[extractProps.length - 1].currentUserId).toBeNull();
});

// G F-1 (E-2 review): when /api/company-profile?mode=list returns no userId, CompanyContext falls back to the Supabase
// AUTH user id (auth.users.id), which is not public.users.id - the id the extension reports (redeem.ts). Comparing it
// would make a false "different user" that re-signing can never clear. Only the server-resolved id is compared.
it.each([
  ['the auth-user fallback', 'auth_fallback'],
  ['the legacy admin sentinel', 'legacy'],
  ['an id with no source tag', undefined],
])('%s -> currentUserId null (never compared)', (_n, source) => {
  mockCtx = { selectedCompanyId: COMPANY, userRole: 'USER', companies: [], user: { userId: USER_B, ...(source ? { userIdSource: source } : {}) } };
  render(<SalesNavExtractPage />);
  expect(extractProps[extractProps.length - 1].currentUserId).toBeNull();
});

describe('CompanyContext tags where the user id came from (resolveContextUserId)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { resolveContextUserId } = jest.requireActual('@/components/CompanyContext');
  it('the list response id -> server', () => {
    expect(resolveContextUserId('db-user-id', 'auth-uid')).toEqual({ userId: 'db-user-id', userIdSource: 'server' });
  });
  it('no list id -> the auth user id, tagged auth_fallback (CompanyContext consumers keep the same userId value)', () => {
    expect(resolveContextUserId('', 'auth-uid')).toEqual({ userId: 'auth-uid', userIdSource: 'auth_fallback' });
    expect(resolveContextUserId(undefined, null)).toEqual({ userId: '', userIdSource: 'auth_fallback' });
  });
});

// G C-2 (review of 95598717f): the provider's list user is BUILT from resolveContextUserId (one source), so the tagged
// source and the userId every consumer reads cannot drift apart, and forcing 'server' (M9) is caught.
describe('CompanyContext builds the list user from ONE source (buildListUserContext)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ctxModule = jest.requireActual('@/components/CompanyContext');
  it('no list id -> the auth user id, tagged auth_fallback; the role / companies are unchanged', () => {
    expect(ctxModule.buildListUserContext({ listUserId: '', authUserId: 'auth-uid', firstRole: 'COMPANY_ADMIN', companyIds: ['c1', 'c2'] }))
      .toEqual({ userId: 'auth-uid', userIdSource: 'auth_fallback', role: 'admin', companyIds: ['c1', 'c2'], defaultCompanyId: 'c1' });
  });
  it('CONTROL: the list id -> server', () => {
    expect(ctxModule.buildListUserContext({ listUserId: 'db-user-id', authUserId: 'auth-uid', firstRole: 'USER', companyIds: [] }))
      .toEqual({ userId: 'db-user-id', userIdSource: 'server', role: 'user', companyIds: [], defaultCompanyId: '' });
  });
  // the provider must USE the builder for the list user (a source pin, with a failing control on a mutated copy)
  const fs = jest.requireActual('fs');
  const path = jest.requireActual('path');
  const src: string = fs.readFileSync(path.resolve(__dirname, '../../../components/CompanyContext.tsx'), 'utf8');
  const wired = (s: string) => /const nextUser(?::\s*UserContext)?\s*=\s*buildListUserContext\(/.test(s)
    && !/userIdSource:\s*'server'/.test(s.replace(/export function resolveContextUserId[\s\S]*?\n}\n/, ''));
  it('the provider builds nextUser with buildListUserContext and nowhere hard-codes userIdSource: \'server\'', () => {
    expect(wired(src)).toBe(true);
  });
  it('CONTROL: the pin fails on a copy with the source forced to server (M9) or the builder bypassed', () => {
    expect(wired(src.replace(/const nextUser(?::\s*UserContext)?\s*=\s*buildListUserContext\(/, 'const nextUser = ({ userIdSource: \'server\' }) && buildListUserContext('))).toBe(false);
    expect(wired(src.replace(/const nextUser(?::\s*UserContext)?\s*=\s*buildListUserContext\(/, 'const nextUser = makeUser('))).toBe(false);
  });
});
