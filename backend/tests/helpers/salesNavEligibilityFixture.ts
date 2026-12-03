/**
 * Round 32 (Agent B): a synthetic `setup.eligibility` with EVERY request gate open (the server's
 * accountEligibility.evaluateRequestReadiness answer for an eligible, verified account). For page tests that exercise
 * what happens AFTER submit; the gates themselves are tested in salesNavRequestForm.dom.test.tsx and
 * salesNavAccountEligibility.test.ts. Codes only - no member, session or user ids.
 */
export const OPEN_ELIGIBILITY = Object.freeze({
  signals: {
    omnivyraUser: 'present', companyMembership: 'active', linkedinOAuth: 'not_checked', providerIdentity: 'bound',
    subscription: { state: 'verified', mechanism: 'synthetic_authorised_mechanism', verifiedAt: '2026-12-03T11:00:00.000Z', expiresAt: null },
    chromeSession: 'ready', managedBrowserSession: 'login_disabled', agreement: 'accepted',
    providerAuthorisation: { extension: true, playwright: false }, integration: 'enabled',
  },
  readiness: {
    states: ['chrome_ready', 'managed_browser_unavailable', 'provider_authorisation_pending'], blockers: [], canSubmit: true,
    account: { eligible: true, refusal: null },
    engines: { chrome: { ready: true }, managedBrowser: { ready: false, why: 'session_login_disabled' } },
  },
  allowance: { dailyLimit: 150, usedToday: 10, remaining: 140 },
  accountReadiness: { association: { state: 'associated', accountLabel: null }, subscription: { state: 'verified', verifiedAt: '2026-12-03T11:00:00.000Z' } },
  subscriptionVerification: { mechanism: 'authorised' },
  quantityLimit: 'not_supported',
});

/** The same, with the given blockers closing submit (the server never sends canSubmit with a blocker). */
export function closedEligibility(blockers: string[], over: Record<string, unknown> = {}) {
  return { ...OPEN_ELIGIBILITY, readiness: { ...OPEN_ELIGIBILITY.readiness, blockers, canSubmit: false, ...over } };
}
