/**
 * Sales Navigator saved-list REQUEST - the fixed words for every readiness state and every closed gate (round 32,
 * owner brief section 6 C1/C2). Pure: the server decides (backend/services/salesNav/accountEligibility.ts); this file
 * only says it. Every blocker says WHY submit is disabled, WHAT is next, and WHO acts. No state is ever worded as
 * available or successful unless the server said so.
 */

export type RequestBlockerCode =
  | 'user_unknown' | 'membership_unreadable' | 'member_departed' | 'company_inactive'
  | 'identity_unreadable' | 'account_not_connected' | 'member_not_owned' | 'identity_mismatch'
  | 'free_linkedin_account' | 'subscription_expired' | 'subscription_unreadable' | 'subscription_unverified'
  | 'integration_unreadable' | 'integration_not_enabled' | 'integration_suspended' | 'notice_not_accepted' | 'notice_not_final'
  | 'integration_agreement_unavailable'
  | 'consent_withdrawn' | 'agreement_superseded' | 'agreement_unreadable' | 'agreement_pending'
  | 'provider_authorisation_pending' | 'chrome_session_revoked' | 'no_execution_engine'
  | 'allowance_unreadable' | 'allowance_exhausted' | 'allowance_refused';

export type RequestReadinessStateCode =
  | 'chrome_ready' | 'chrome_unavailable' | 'managed_browser_ready' | 'managed_browser_unavailable'
  | 'provider_authorisation_pending' | 'agreement_pending' | 'subscription_unverified' | 'allowance_exhausted'
  | 'account_auth_unavailable' | 'integration_suspended';

export type BlockerOwner = 'you' | 'company_admin' | 'omnivyra' | 'linkedin';

export const OWNER_LABEL: Readonly<Record<BlockerOwner, string>> = Object.freeze({
  you: 'You',
  company_admin: 'Your company administrator',
  omnivyra: 'Omnivyra',
  linkedin: 'LinkedIn (external provider)',
});

export interface BlockerText { readonly why: string; readonly next: string; readonly owner: BlockerOwner }

/** Record over the closed union: a new server blocker does not compile until it has words here. */
export const BLOCKER_TEXT: Readonly<Record<RequestBlockerCode, BlockerText>> = Object.freeze({
  user_unknown: { why: "We couldn't confirm who is signed in to Omnivyra.", next: 'Sign in to Omnivyra again, then reload this page.', owner: 'you' },
  membership_unreadable: { why: "We couldn't check your membership of this company right now.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  member_departed: { why: 'Your account is no longer an active member of this company in Omnivyra.', next: 'Ask your company administrator to restore your access.', owner: 'company_admin' },
  company_inactive: { why: "This company's Omnivyra account is not active.", next: 'Contact Omnivyra support.', owner: 'omnivyra' },
  identity_unreadable: { why: "We couldn't check which Sales Navigator account is connected.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  account_not_connected: { why: 'No Sales Navigator account is connected for you yet.', next: 'Sign in the Omnivyra Sales Navigator extension in Chrome and open Sales Navigator as yourself.', owner: 'you' },
  member_not_owned: { why: 'The Sales Navigator account this request would use is no longer connected to your Omnivyra account.', next: 'Sign in the Sales Navigator extension again with the LinkedIn account you want to use, then press "Check again".', owner: 'you' },
  identity_mismatch: { why: 'A different LinkedIn account is signed in than the one connected to Omnivyra.', next: 'Sign in to LinkedIn in Chrome as the account you connected, or connect this one instead.', owner: 'you' },
  free_linkedin_account: { why: 'The connected LinkedIn account does not have Sales Navigator. Free LinkedIn accounts cannot be used.', next: 'Connect a LinkedIn account with an active Sales Navigator subscription.', owner: 'you' },
  subscription_expired: { why: "The Sales Navigator seat record for the connected account has expired.", next: 'Ask your Company Admin to renew the Sales Navigator seat attestation for the connected account (Team seats), then press "Check again".', owner: 'company_admin' },
  subscription_unreadable: { why: "We couldn't check the Sales Navigator subscription right now.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  subscription_unverified: { why: 'Omnivyra has no Sales Navigator seat on record for the connected account. Until a seat is recorded, nothing is read.', next: 'Ask your Company Admin to attest your Sales Navigator seat (Team seats), then press "Check again".', owner: 'company_admin' },
  integration_unreadable: { why: "We couldn't check whether Sales Navigator is switched on for your company.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  integration_not_enabled: { why: 'Sales Navigator extraction is not switched on for your company.', next: 'Ask Omnivyra to switch it on for your company.', owner: 'omnivyra' },
  integration_suspended: { why: 'Sales Navigator extraction is suspended for your company.', next: 'Contact Omnivyra support.', owner: 'omnivyra' },
  integration_agreement_unavailable: { why: 'Sales Navigator is not available for your company yet: the agreement it needs is not in place on Omnivyra\'s side.', next: 'No action is needed from you. Omnivyra resolves it.', owner: 'omnivyra' },
  notice_not_final: { why: "The Sales Navigator agreement is still awaiting Omnivyra's legal approval, so it cannot be relied on yet.", next: 'No action is needed from you. Omnivyra publishes the final agreement after its legal review.', owner: 'omnivyra' },
  notice_not_accepted: { why: 'Your company has not accepted the Sales Navigator agreement at its current version.', next: 'A Company Admin reads and accepts the Sales Navigator agreement in Sales Navigator settings.', owner: 'you' },
  consent_withdrawn: { why: "Your company's agreement for Sales Navigator was withdrawn, so nothing can be read.", next: 'A company administrator can review and accept the agreement again.', owner: 'company_admin' },
  agreement_superseded: { why: 'The Sales Navigator agreement has a new version that has not been accepted.', next: 'A company administrator reviews and accepts the new version.', owner: 'company_admin' },
  agreement_unreadable: { why: "We couldn't check your company's Sales Navigator agreement right now.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  agreement_pending: { why: "Your company's Sales Navigator agreement is not in place.", next: 'A company administrator reviews and accepts the agreement when Omnivyra makes it available.', owner: 'company_admin' },
  provider_authorisation_pending: { why: 'Omnivyra has not yet received authorisation to run Sales Navigator extraction. Your acceptance does not replace it.', next: 'No action is needed from you. Omnivyra enables it after its legal and provider review.', owner: 'omnivyra' },
  chrome_session_revoked: { why: 'Your Sales Navigator extension session was ended on Omnivyra\'s servers.', next: 'Sign in the Sales Navigator extension again (after the short waiting period), then press "Check again".', owner: 'you' },
  no_execution_engine: { why: 'No way to read your list is ready: the extension is not signed in and open in Chrome, and Omnivyra\'s managed browser is not available.', next: 'Sign in the Omnivyra Sales Navigator extension in Chrome and keep Chrome open, then press "Check again".', owner: 'you' },
  allowance_unreadable: { why: "We couldn't check today's remaining allowance.", next: 'Press "Check again" in a moment.', owner: 'omnivyra' },
  allowance_exhausted: { why: "Today's allowance for this Sales Navigator account is used up.", next: 'Submit again after midnight (UTC), when the allowance resets.', owner: 'you' },
  allowance_refused: { why: 'Omnivyra grants this account no allowance today.', next: 'See the reason under "Today\'s allowance" above.', owner: 'omnivyra' },
});

/**
 * Why the SERVER grants 0 today (20270316000050 salesnav_allowance_status `refusal`, via setup.eligibility.allowance):
 * the words, what is next, and who acts. A Company Admin can never make an account eligible (only a seat record can).
 */
export const ALLOWANCE_REFUSAL_TEXT: Readonly<Record<string, BlockerText>> = Object.freeze({
  not_eligible: { why: 'No Sales Navigator seat is recorded for this account, so its allowance is 0.', next: 'Ask your Company Admin to attest your Sales Navigator seat (Team seats).', owner: 'company_admin' },
  eligibility_expired: { why: 'The Sales Navigator seat record for this account has expired, so its allowance is 0.', next: 'Ask your Company Admin to renew your Sales Navigator seat attestation (Team seats).', owner: 'company_admin' },
  // 060: a Company Admin attestation counts only while the company's agreement acceptance it was made under is current
  attestation_agreement_lapsed: { why: "Your company administrator attested this account's Sales Navigator seat, but your company's acceptance of the Sales Navigator agreement was withdrawn or a new version has not been accepted, so its allowance is 0.", next: 'Ask your company administrator to accept the current Sales Navigator agreement.', owner: 'company_admin' },
  // owner brief §7 (display-only word): the allowance check counts an attestation only while its acceptance is the
  // NEWEST acceptance row of the agreement; a newer one (even withdrawn) makes it 0 although the acceptance is current
  // G F1 on §3 (display-only word): the acceptance is current, but the attestation was made under other wording
  attestation_wording_changed: { why: "Your company administrator attested this account's Sales Navigator seat, but the attestation wording in the Sales Navigator agreement has changed since, so its allowance is 0.", next: 'Ask your company administrator to renew the seat attestation for this account in Team seats.', owner: 'company_admin' },
  attestation_newer_acceptance_live: { why: "Your company administrator attested this account's Sales Navigator seat under your company's current acceptance of the Sales Navigator agreement, but a newer acceptance of that agreement is also on record, so the allowance check does not count the attestation and its allowance is 0.", next: 'Ask your company administrator to withdraw the current acceptance, accept the Sales Navigator agreement again and then record the seat attestation again.', owner: 'company_admin' },
  company_not_entitled: { why: 'Your company has no Sales Navigator entitlement yet, so every account reads 0.', next: 'Ask your Omnivyra Super Admin to set your company\'s Sales Navigator entitlement.', owner: 'omnivyra' },
  company_suspended: { why: "Your company's Sales Navigator allowance is suspended.", next: 'Contact Omnivyra support.', owner: 'omnivyra' },
  account_suspended: { why: "Your company administrator suspended this account's Sales Navigator allowance.", next: 'Ask your company administrator to resume it.', owner: 'company_admin' },
  not_owner: { why: 'This Sales Navigator account is not linked to your company in Omnivyra.', next: 'Sign in the Sales Navigator extension again with your own account, then press "Check again".', owner: 'you' },
});

/** Words for an allowance refusal; an unknown word is still a refusal (never shown as an allowance). */
export function allowanceRefusalText(code: string): BlockerText {
  return Object.prototype.hasOwnProperty.call(ALLOWANCE_REFUSAL_TEXT, code) ? ALLOWANCE_REFUSAL_TEXT[code]
    : { why: 'Omnivyra grants this account no allowance today.', next: 'Contact Omnivyra support.', owner: 'omnivyra' };
}

export const STATE_TEXT: Readonly<Record<RequestReadinessStateCode, string>> = Object.freeze({
  chrome_ready: 'Chrome extension: ready',
  chrome_unavailable: 'Chrome extension: unavailable',
  managed_browser_ready: 'Omnivyra managed browser: ready',
  managed_browser_unavailable: 'Omnivyra managed browser: unavailable',
  provider_authorisation_pending: 'Provider authorisation: pending',
  agreement_pending: 'Agreement: pending',
  subscription_unverified: 'Sales Navigator subscription: not verified',
  allowance_exhausted: "Today's allowance: used up",
  account_auth_unavailable: 'Account sign-in: unavailable',
  integration_suspended: 'Integration: suspended or not switched on',
});

const UNKNOWN_BLOCKER: BlockerText = { why: 'Sales Navigator extraction is not available right now.', next: 'Press "Check again" in a moment.', owner: 'omnivyra' };

/** Words for a server code; an unknown code is never shown as "ready". */
export function blockerText(code: string): BlockerText {
  return Object.prototype.hasOwnProperty.call(BLOCKER_TEXT, code) ? BLOCKER_TEXT[code as RequestBlockerCode] : UNKNOWN_BLOCKER;
}

/** The disabled-submit explanation: one line naming the first thing to do. */
export function disabledSubmitReason(blockers: readonly string[]): string {
  if (!blockers.length) return '';
  const first = blockerText(blockers[0]);
  return `Submit is unavailable: ${first.why}`;
}

/**
 * Integration 2026-12-04: the EXACT list of unmet prerequisites shown next to the disabled submit button - the page's
 * hard stops first (the legal stop, an incomplete setup checklist), then every server blocker, then the link.
 */
export function unmetPrerequisites(input: { hardStops: readonly string[]; readable: boolean; blockers: readonly string[]; urlOk: boolean }): string[] {
  const out = [...input.hardStops];
  if (!input.readable) out.push("We couldn't check whether your account can submit a list right now.");
  else for (const b of input.blockers) out.push(blockerText(b).why);
  if (!input.urlOk) out.push('Paste a Sales Navigator saved lead list, saved search or people search link.');
  return Array.from(new Set(out));
}
