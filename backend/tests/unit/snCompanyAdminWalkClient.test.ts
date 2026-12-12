/**
 * Company Admin walk gap 3 (CT ruling 2026-12-12): the SN agreement client (onboardingClient.post) read every 5xx as
 * 'unknown' BEFORE it read the server's code, so the two DEFINITE pre-write refusals the governance routes answer with
 * 503 - membership_unknown and acceptance_state_unreadable (acceptanceService.ts: thrown before any write) - could never
 * show their own words. Now: a 503 whose body is the governance route's own refusal shape
 * ({ error: 'INTEGRATION_AGREEMENT_<X>_REFUSED', code }) with one of THOSE codes is a refusal; everything else at 5xx
 * stays 'unknown' (the lost-response rule: write_failed may have committed; a synthetic / codeless 503 says nothing).
 * Every refusal row is paired with an 'unknown' CONTROL so the rule is not vacuous.
 */
// A MODULE, not a global script (scoped tsc on the batch merge: TS2451 - its top-level const COMPANY collided with
// another script test file's in one program; CI's full typecheck would see the same)
export {};

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const client = require('../../../components/prospects/salesnav/onboarding/onboardingClient');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const PAYLOAD = {
  shownVersion: 'sn-1', shownTextSha256: 'c'.repeat(64), legalCompanyName: 'Acme', authorityConfirmed: true,
  acceptedByName: 'A Admin', timezone: 'UTC', requestedScopes: [], idempotencyKey: 'sn-ui-k1',
};
const CALLS: Array<[string, () => Promise<unknown>, string]> = [
  ['accept', () => client.acceptSalesNavAgreement(COMPANY, PAYLOAD), 'INTEGRATION_AGREEMENT_ACCEPT_REFUSED'],
  ['withdraw', () => client.withdrawSalesNavAgreement(COMPANY, '22222222-2222-4333-8444-555555555555'), 'INTEGRATION_AGREEMENT_WITHDRAW_REFUSED'],
  ['request', () => client.requestSalesNavAcceptance(COMPANY), 'INTEGRATION_AGREEMENT_REQUEST_REFUSED'],
];
beforeEach(() => mockApiFetch.mockReset());

describe('walk gap 3: a definite pre-write 503 is a refusal with its own words', () => {
  it.each(CALLS)('%s: 503 membership_unknown -> refused, and the membership words show', async (_n, call, error) => {
    mockApiFetch.mockResolvedValue(json(503, { error, code: 'membership_unknown' }));
    const out = await call();
    expect(out).toEqual({ outcome: 'refused', code: 'membership_unknown', status: 503 });
    expect(client.refusalText((out as { code: string }).code)).toBe('We could not verify your membership. Please try again.');
  });
  it('accept: 503 acceptance_state_unreadable -> refused, and its words show', async () => {
    mockApiFetch.mockResolvedValue(json(503, { error: 'INTEGRATION_AGREEMENT_ACCEPT_REFUSED', code: 'acceptance_state_unreadable' }));
    const out = await client.acceptSalesNavAgreement(COMPANY, PAYLOAD);
    expect(out).toEqual({ outcome: 'refused', code: 'acceptance_state_unreadable', status: 503 });
    expect(client.refusalText(out.code)).toMatch(/couldn't check your company's current acceptance\. Nothing was recorded/);
  });
});

describe('walk gap 3 CONTROLS: every other 5xx stays unknown (it may have committed, or says nothing)', () => {
  it.each(CALLS)('%s: 503 write_failed (may have committed) -> unknown', async (_n, call, error) => {
    mockApiFetch.mockResolvedValue(json(503, { error, code: 'write_failed' }));
    expect(await call()).toEqual({ outcome: 'unknown' });
  });
  it.each([
    ['a codeless 503 (apiFetch synthetic / proxy)', json(503, null)],
    ['a 503 with a pre-write code but NOT the governance refusal shape', json(503, { code: 'membership_unknown' })],
    ['a 503 with a pre-write code under another error name', json(503, { error: 'SERVICE_UNAVAILABLE', code: 'membership_unknown' })],
    ['a 500 carrying a pre-write code (the routes never send it)', json(500, { error: 'INTEGRATION_AGREEMENT_ACCEPT_REFUSED', code: 'membership_unknown' })],
    ['the route\'s own 500', json(500, { error: 'INTEGRATION_AGREEMENT_ACCEPT_FAILED' })],
  ])('accept: %s -> unknown', async (_n, answer) => {
    mockApiFetch.mockResolvedValue(answer);
    expect(await client.acceptSalesNavAgreement(COMPANY, PAYLOAD)).toEqual({ outcome: 'unknown' });
  });
  it('CONTROL: a 4xx refusal is unchanged; a thrown fetch is unknown', async () => {
    mockApiFetch.mockResolvedValue(json(409, { error: 'INTEGRATION_AGREEMENT_ACCEPT_REFUSED', code: 'stale_text' }));
    expect(await client.acceptSalesNavAgreement(COMPANY, PAYLOAD)).toEqual({ outcome: 'refused', code: 'stale_text', status: 409 });
    mockApiFetch.mockRejectedValue(new Error('network'));
    expect(await client.acceptSalesNavAgreement(COMPANY, PAYLOAD)).toEqual({ outcome: 'unknown' });
  });
});
