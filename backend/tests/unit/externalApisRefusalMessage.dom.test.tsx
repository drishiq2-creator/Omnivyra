/**
 * @jest-environment jsdom
 *
 * G on 13af313b0 NB-1: the External APIs admin hook shows the route's own failure reason. The YouTube quota refusal
 * answers { error: 'YouTube quota refused for this attempt', code, reason, ... } (no `message`); the hook used to read
 * only `message` and showed a generic "Connection failed" / "Failed to validate API.".
 * The production hook runs here; the router, the company context and fetchWithAuth are fakes.
 */
import { renderHook, act } from '@testing-library/react';

const REFUSAL = {
  error: 'YouTube quota refused for this attempt', code: 'YOUTUBE_QUOTA_REFUSED', reason: 'quota', kind: 'intelligence', units: 100,
  earlier_attempts_may_have_reached_youtube: false,
};
let answers: Record<string, { status: number; body: unknown }> = {};

jest.mock('next/router', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn(), query: {}, pathname: '/external-apis', asPath: '/external-apis' }) }));
jest.mock('../../../components/CompanyContext', () => ({
  useCompanyContext: () => ({
    selectedCompanyId: 'co-1', companies: [], isLoading: false, isAuthenticated: false, userRole: 'COMPANY_ADMIN',
    hasPermission: () => true, setSelectedCompanyId: jest.fn(),
  }),
}));
jest.mock('../../../utils/getAuthToken', () => ({ getAuthToken: jest.fn(async () => 'token') }));
jest.mock('../../../components/community-ai/fetchWithAuth', () => ({
  fetchWithAuth: jest.fn(async (url: string) => {
    const hit = Object.entries(answers).find(([k]) => url.includes(k));
    const a = hit ? hit[1] : { status: 200, body: {} };
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
  }),
}));

import { useExternalApisState } from '../../../hooks/useExternalApisState';

beforeEach(() => {
  answers = {};
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('External APIs hook: a failed call shows the route’s reason', () => {
  it('CRITICAL test-connection: a YouTube quota refusal (429 { error }) shows the refusal text, not "Connection failed"', async () => {
    answers = { '/test-connection': { status: 429, body: REFUSAL } };
    const { result } = renderHook(() => useExternalApisState());
    await act(async () => { await result.current.testConnectionApi('src-yt'); });
    expect(result.current.errorMessage).toBe('YouTube quota refused for this attempt');
  });
  it('CRITICAL validate: a YouTube quota refusal shows the refusal text, not "Failed to validate API."', async () => {
    answers = { '/validate': { status: 429, body: REFUSAL } };
    const { result } = renderHook(() => useExternalApisState());
    await act(async () => { await result.current.validateApi('src-yt'); });
    expect(result.current.errorMessage).toBe('YouTube quota refused for this attempt');
  });
  it('CONTROL: a service result with `message` still shows that message', async () => {
    answers = { '/test-connection': { status: 200, body: { success: false, status: 401, message: 'Unauthorized: check the key', latency_ms: 3 } } };
    const { result } = renderHook(() => useExternalApisState());
    await act(async () => { await result.current.testConnectionApi('src-1'); });
    expect(result.current.errorMessage).toBe('Unauthorized: check the key');
  });
  it('CONTROL: a body with neither keeps the generic text', async () => {
    answers = { '/validate': { status: 500, body: {} } };
    const { result } = renderHook(() => useExternalApisState());
    await act(async () => { await result.current.validateApi('src-1'); });
    expect(result.current.errorMessage).toBe('Failed to validate API.');
  });
});
