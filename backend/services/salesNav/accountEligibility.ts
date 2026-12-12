/**
 * Sales Navigator ACCOUNT ELIGIBILITY (round 32, owner brief section 5; Agent B). PURE: no reads, no env, no imports.
 *
 * Nine SEPARATE signals, none inferred from another (owner brief section 5 / A4):
 *   omnivyraUser            the verified Omnivyra user (the session's / the run's user)
 *   companyMembership       an ACTIVE role in an ACTIVE company, checked NOW (a departed member is refused)
 *   linkedinOAuth           a LinkedIn OAuth connection of the user (social_accounts). REPORTED ONLY: OAuth proves
 *                           neither a Sales Navigator subscription nor the Sales Navigator member identity, and it
 *                           never opens or closes anything here
 *   providerIdentity        the Sales Navigator member the user's OWN extension attested (THE binding port,
 *                           memberBinding.ts) - never another user's binding
 *   subscription            Sales Navigator subscription eligibility of that member. 'verified' ONLY from an
 *                           AUTHORISED mechanism (AUTHORISED_SUBSCRIPTION_MECHANISMS, EMPTY today) - anything else
 *                           is 'unverified', which FAILS CLOSED (see SN-SUBSCRIPTION note in the report)
 *   chromeSession           the user's own 'salesnav' extension session (heartbeat freshness, product, member, server
 *                           revocation watermark). A heartbeat is NOT provider authentication
 *   managedBrowserSession   the user's own tenant Playwright session (rpa_sessions) + worker + login block (#17)
 *   agreement               the TPIG customer agreement (read through the existing gate; never implemented here)
 *   providerAuthorisation   the per-engine legal switch (SALESNAV_<T>_LEGAL_CLEARED) - LinkedIn/legal permission,
 *                           which a customer's acceptance NEVER satisfies
 * plus the company integration state (tenant flags / company suspension).
 *
 * Rules (each has a synthetic test with a control in salesNavAccountEligibility.test.ts):
 *   free LinkedIn refused; unverified subscription refused; expired / revoked / disconnected refused; departed member
 *   refused; identity mismatch refused; withdrawn consent refused; provider + legal restrictions stay enforceable.
 */

// -- signals ---------------------------------------------------------------------------------------------------------

export type MembershipSignal = 'active' | 'departed' | 'company_inactive' | 'unreadable';
export type OAuthSignal = 'connected' | 'not_connected' | 'unreadable' | 'not_checked';
/** 'not_owned' (G C-1): the RUN's member is not the member this user has bound in this company (a rebind, an unbind). */
export type ProviderIdentitySignal = 'bound' | 'unbound' | 'mismatch' | 'not_owned' | 'unreadable';
export type SubscriptionState = 'verified' | 'unverified' | 'free_account' | 'expired' | 'unreadable';
export type ChromeSessionSignal =
  | 'ready' | 'not_connected' | 'stale' | 'wrong_product' | 'revoked' | 'identity_mismatch' | 'membership_revoked'
  | 'account_not_associated' | 'unreadable';
export type ManagedSessionSignal = 'ready' | 'login_disabled' | 'no_session' | 'session_invalid' | 'worker_unavailable' | 'unreadable';
export type AgreementSignal = 'accepted' | 'pending' | 'withdrawn' | 'superseded' | 'not_evaluated' | 'unreadable';
/** agreement_unavailable (G S3): the SN agreement gate refused for a reason that is Omnivyra's (not "couldn't check"). */
export type IntegrationSignal = 'enabled' | 'not_enabled' | 'notice_not_accepted' | 'notice_not_final' | 'agreement_unavailable' | 'suspended' | 'unreadable';

export interface SubscriptionSignal {
  readonly state: SubscriptionState;
  /** The mechanism that produced the answer (null = none). Never a credential. */
  readonly mechanism: string | null;
  readonly verifiedAt: string | null;
  readonly expiresAt: string | null;
}

export interface SalesNavEligibilitySignals {
  readonly omnivyraUser: 'present' | 'missing';
  readonly companyMembership: MembershipSignal;
  readonly linkedinOAuth: OAuthSignal;
  readonly providerIdentity: ProviderIdentitySignal;
  readonly subscription: SubscriptionSignal;
  readonly chromeSession: ChromeSessionSignal;
  readonly managedBrowserSession: ManagedSessionSignal;
  readonly agreement: AgreementSignal;
  readonly providerAuthorisation: { readonly extension: boolean; readonly playwright: boolean };
  readonly integration: IntegrationSignal;
}

// -- subscription verification ---------------------------------------------------------------------------------------

/**
 * The mechanisms whose 'verified' answer is honoured. Owner decision 2026-12-04 + CT/G ruling (integration): Super
 * Admin seat evidence ('super_admin_seat_evidence' = contract.SALESNAV_ELIGIBILITY_MECHANISM) and - 060, owner D-3
 * changed 2026-12-04 - a Company Admin seat attestation ('company_admin_seat_attestation' =
 * contract.SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM), both Agent C's salesnav_account_eligibility record. Each counts
 * ONLY through the seat-evidence adapter (seatEvidence.ts normaliseSeatEvidence: an answer naming either that the
 * adapter did not mint is 'unverified'), and an attestation only while the TPIG acceptance it was made under is active
 * and current. An OAuth sign-in still proves nothing. Adding another is an owner + counsel decision; a code change,
 * never a flag. Literal here: this module is pure (no imports).
 */
export const AUTHORISED_SUBSCRIPTION_MECHANISMS: readonly string[] = Object.freeze(['super_admin_seat_evidence', 'company_admin_seat_attestation']);

/** What a verifier answers (structural; a port supplies it). Anything malformed is 'unverified'. */
export interface SubscriptionEvidence {
  readonly state: SubscriptionState;
  readonly mechanism?: string | null;
  readonly verifiedAt?: string | null;
  readonly expiresAt?: string | null;
}

export const UNVERIFIED_SUBSCRIPTION: SubscriptionSignal = Object.freeze({ state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null });

/**
 * Normalise a verifier's answer. 'verified' survives ONLY with an authorised mechanism, a parseable verifiedAt that is
 * not in the future, and (when present) an expiresAt still ahead; a passed expiry is 'expired'. 'free_account' /
 * 'expired' / 'unreadable' are kept (they refuse on their own). Everything else is 'unverified'.
 */
export function normaliseSubscription(
  raw: SubscriptionEvidence | null | undefined, now: Date, authorised: readonly string[] = AUTHORISED_SUBSCRIPTION_MECHANISMS,
): SubscriptionSignal {
  if (!raw || typeof raw !== 'object') return UNVERIFIED_SUBSCRIPTION;
  const mechanism = typeof raw.mechanism === 'string' && raw.mechanism ? raw.mechanism : null;
  if (raw.state === 'free_account' || raw.state === 'unreadable') return { state: raw.state, mechanism, verifiedAt: null, expiresAt: null };
  const expMs = typeof raw.expiresAt === 'string' ? Date.parse(raw.expiresAt) : NaN;
  const expiresAt = Number.isFinite(expMs) ? new Date(expMs).toISOString() : null;
  if (raw.state === 'expired') return { state: 'expired', mechanism, verifiedAt: null, expiresAt };
  if (raw.state !== 'verified') return { ...UNVERIFIED_SUBSCRIPTION, mechanism };
  if (!mechanism || !authorised.includes(mechanism)) return { ...UNVERIFIED_SUBSCRIPTION, mechanism };
  const atMs = typeof raw.verifiedAt === 'string' ? Date.parse(raw.verifiedAt) : NaN;
  if (!Number.isFinite(atMs) || atMs > now.getTime() + 60_000) return { ...UNVERIFIED_SUBSCRIPTION, mechanism };
  if (raw.expiresAt != null && !Number.isFinite(expMs)) return { ...UNVERIFIED_SUBSCRIPTION, mechanism };
  if (Number.isFinite(expMs) && expMs <= now.getTime()) return { state: 'expired', mechanism, verifiedAt: new Date(atMs).toISOString(), expiresAt };
  return { state: 'verified', mechanism, verifiedAt: new Date(atMs).toISOString(), expiresAt };
}

// -- the decision ----------------------------------------------------------------------------------------------------

/** Why the ACCOUNT is not eligible (closed set; the UI maps each to fixed words). Order = report order. */
export const ACCOUNT_REFUSALS = [
  'user_unknown', 'membership_unreadable', 'member_departed', 'company_inactive',
  'identity_unreadable', 'account_not_connected', 'member_not_owned', 'identity_mismatch',
  'free_linkedin_account', 'subscription_expired', 'subscription_unreadable', 'subscription_unverified',
] as const;
export type AccountRefusal = (typeof ACCOUNT_REFUSALS)[number];

/** The whole request's blockers: the account's, plus agreement / authorisation / integration / engine. */
export const REQUEST_BLOCKERS = [
  ...ACCOUNT_REFUSALS,
  'integration_unreadable', 'integration_not_enabled', 'integration_suspended', 'notice_not_accepted', 'notice_not_final',
  'integration_agreement_unavailable',
  'consent_withdrawn', 'agreement_superseded', 'agreement_unreadable', 'agreement_pending',
  'provider_authorisation_pending', 'chrome_session_revoked', 'no_execution_engine',
  'allowance_unreadable', 'allowance_exhausted', 'allowance_refused',
] as const;
export type RequestBlocker = (typeof REQUEST_BLOCKERS)[number];

/**
 * The ACCOUNT-level decision (membership, identity, subscription). The gate the execution governance composes after
 * the provider gate and TPIG (accountEligibilityGovernance.ts). Pure; first refusal wins (ACCOUNT_REFUSALS order).
 */
export function accountRefusal(s: Pick<SalesNavEligibilitySignals, 'omnivyraUser' | 'companyMembership' | 'providerIdentity' | 'subscription'>): AccountRefusal | null {
  if (s.omnivyraUser !== 'present') return 'user_unknown';
  if (s.companyMembership === 'unreadable') return 'membership_unreadable';
  if (s.companyMembership === 'departed') return 'member_departed';
  if (s.companyMembership !== 'active') return 'company_inactive';
  if (s.providerIdentity === 'unreadable') return 'identity_unreadable';
  if (s.providerIdentity === 'unbound') return 'account_not_connected';
  if (s.providerIdentity === 'not_owned') return 'member_not_owned';
  if (s.providerIdentity !== 'bound') return 'identity_mismatch';
  const sub = s.subscription?.state;
  if (sub === 'free_account') return 'free_linkedin_account';
  if (sub === 'expired') return 'subscription_expired';
  if (sub === 'unreadable') return 'subscription_unreadable';
  if (sub !== 'verified') return 'subscription_unverified';
  return null;
}

export type EngineState = { readonly ready: true } | { readonly ready: false; readonly why: string };

/** An engine is usable only with its OWN session ready AND its own legal switch on. */
export function engineStates(s: SalesNavEligibilitySignals): { chrome: EngineState; managedBrowser: EngineState } {
  const chrome: EngineState = s.chromeSession !== 'ready' ? { ready: false, why: `session_${s.chromeSession}` }
    : s.providerAuthorisation.extension !== true ? { ready: false, why: 'provider_authorisation_pending' } : { ready: true };
  const managedBrowser: EngineState = s.managedBrowserSession !== 'ready' ? { ready: false, why: `session_${s.managedBrowserSession}` }
    : s.providerAuthorisation.playwright !== true ? { ready: false, why: 'provider_authorisation_pending' } : { ready: true };
  return { chrome, managedBrowser };
}

/**
 * Today's allowance AS THE SERVER WILL GRANT IT (CT/G ruling: Agent C owns the numbers): 20270316000050
 * salesnav_allowance_status for THIS member (store.allowanceStatusToday) - the same limits every reservation applies.
 * Never resolveDailyCap / a default.
 */
export interface AllowanceView {
  /** THIS account's daily allowance (0 when the database refuses it: see refusal). */
  readonly dailyLimit: number;
  readonly usedToday: number;
  /** The STRICTEST of the account's and the company's remaining (what a reservation can actually get). */
  readonly remaining: number;
  /** The company's aggregate allowance (sum of eligible allocations, capped by the entitlement) and what is left. */
  readonly companyCap?: number;
  readonly companyRemaining?: number;
  /** Why the database grants 0 (not_eligible | eligibility_expired | account_suspended | company_suspended |
   *  company_not_entitled | not_owner); null when it grants. */
  readonly refusal?: string | null;
}

/** The C2 readiness states (owner brief section 6). Several hold at once. */
export type RequestReadinessState =
  | 'chrome_ready' | 'chrome_unavailable' | 'managed_browser_ready' | 'managed_browser_unavailable'
  | 'provider_authorisation_pending' | 'agreement_pending' | 'subscription_unverified' | 'allowance_exhausted'
  | 'account_auth_unavailable' | 'integration_suspended';

export interface RequestReadiness {
  readonly states: readonly RequestReadinessState[];
  /** Every closed mandatory gate, in the order to fix them. Empty <=> canSubmit. */
  readonly blockers: readonly RequestBlocker[];
  readonly canSubmit: boolean;
  readonly account: { readonly eligible: boolean; readonly refusal: AccountRefusal | null };
  readonly engines: { readonly chrome: EngineState; readonly managedBrowser: EngineState };
}

/**
 * The whole saved-list request decision. Submit is enabled ONLY when every mandatory gate is open: the account is
 * eligible, the integration is enabled with the notice accepted, the agreement is accepted, at least one engine has
 * its own session AND its own legal switch, and the remaining allowance is known and above zero. `allowance` null =
 * unreadable (never "plenty"). The server re-checks every gate on submit and at every execution step.
 */
export function evaluateRequestReadiness(s: SalesNavEligibilitySignals, allowance: AllowanceView | null): RequestReadiness {
  const refusal = accountRefusal(s);
  const engines = engineStates(s);
  const blockers: RequestBlocker[] = [];
  if (refusal) blockers.push(refusal);
  if (s.integration === 'unreadable') blockers.push('integration_unreadable');
  else if (s.integration === 'not_enabled') blockers.push('integration_not_enabled');
  else if (s.integration === 'suspended') blockers.push('integration_suspended');
  else if (s.integration === 'notice_not_accepted') blockers.push('notice_not_accepted');
  else if (s.integration === 'notice_not_final') blockers.push('notice_not_final');
  else if (s.integration === 'agreement_unavailable') blockers.push('integration_agreement_unavailable');
  if (s.agreement === 'withdrawn') blockers.push('consent_withdrawn');
  else if (s.agreement === 'superseded') blockers.push('agreement_superseded');
  else if (s.agreement === 'unreadable') blockers.push('agreement_unreadable');
  else if (s.agreement !== 'accepted') blockers.push('agreement_pending');
  if (!s.providerAuthorisation.extension && !s.providerAuthorisation.playwright) blockers.push('provider_authorisation_pending');
  if (!engines.chrome.ready && !engines.managedBrowser.ready) {
    blockers.push(s.chromeSession === 'revoked' ? 'chrome_session_revoked' : 'no_execution_engine');
  }
  // no connected account: the account refusal above already says so (there is no member to read an allowance for)
  if (!allowance) { if (s.providerIdentity === 'bound') blockers.push('allowance_unreadable'); }
  else if (typeof allowance.refusal === 'string' && allowance.refusal) blockers.push('allowance_refused');
  else if (allowance.remaining <= 0) blockers.push('allowance_exhausted');

  const states: RequestReadinessState[] = [
    engines.chrome.ready ? 'chrome_ready' : 'chrome_unavailable',
    engines.managedBrowser.ready ? 'managed_browser_ready' : 'managed_browser_unavailable',
  ];
  if (!s.providerAuthorisation.extension || !s.providerAuthorisation.playwright) states.push('provider_authorisation_pending');
  if (s.agreement !== 'accepted') states.push('agreement_pending');
  if (s.subscription.state !== 'verified') states.push('subscription_unverified');
  if (allowance && allowance.remaining <= 0) states.push('allowance_exhausted');
  if (s.providerIdentity !== 'bound' || ['revoked', 'identity_mismatch', 'membership_revoked', 'account_not_associated'].includes(s.chromeSession)) {
    states.push('account_auth_unavailable');
  }
  if (s.integration === 'suspended' || s.integration === 'not_enabled' || s.companyMembership === 'company_inactive') states.push('integration_suspended');

  return {
    states, blockers, canSubmit: blockers.length === 0,
    account: { eligible: refusal === null, refusal }, engines,
  };
}

// -- Agent A's onboarding contract (components/prospects/salesnav/onboarding/readinessTypes.ts, structurally) -------

export type AccountAssociationView =
  | { readonly state: 'associated'; readonly accountLabel: string | null }
  | { readonly state: 'not_associated' }
  | { readonly state: 'refused'; readonly reason: 'revoked' | 'expired' | 'disconnected' | 'departed_member' | 'identity_mismatch' }
  | { readonly state: 'unavailable_legal_stop' }
  | { readonly state: 'unknown' };
export type SubscriptionEligibilityView =
  | { readonly state: 'verified'; readonly verifiedAt: string }
  | { readonly state: 'not_eligible'; readonly reason: 'free_account' | 'subscription_expired' | 'identity_mismatch' | 'consent_withdrawn' }
  | { readonly state: 'not_yet_verifiable'; readonly reason: 'no_supported_mechanism' | 'legal_stop' | 'no_account_associated' | 'seat_not_recorded' }
  | { readonly state: 'unknown' };

/**
 * The account signal in the shape of Agent A's SalesNavAccountReadinessSignal. `legalStop`: no engine is legally
 * cleared (association reads a LinkedIn page, so an UNBOUND user cannot associate while it holds).
 */
export function toAccountReadinessSignal(s: SalesNavEligibilitySignals, legalStop: boolean): {
  association: AccountAssociationView; subscription: SubscriptionEligibilityView;
} {
  let association: AccountAssociationView;
  if (s.companyMembership === 'departed') association = { state: 'refused', reason: 'departed_member' };
  else if (s.providerIdentity === 'unreadable' || s.companyMembership === 'unreadable') association = { state: 'unknown' };
  else if (s.providerIdentity === 'mismatch' || s.providerIdentity === 'not_owned' || s.chromeSession === 'identity_mismatch') association = { state: 'refused', reason: 'identity_mismatch' };
  else if (s.providerIdentity === 'unbound') association = legalStop ? { state: 'unavailable_legal_stop' } : { state: 'not_associated' };
  else if (s.chromeSession === 'revoked') association = { state: 'refused', reason: 'revoked' };
  else association = { state: 'associated', accountLabel: null };

  let subscription: SubscriptionEligibilityView;
  if (s.agreement === 'withdrawn') subscription = { state: 'not_eligible', reason: 'consent_withdrawn' };
  else if (s.subscription.state === 'free_account') subscription = { state: 'not_eligible', reason: 'free_account' };
  else if (s.subscription.state === 'expired') subscription = { state: 'not_eligible', reason: 'subscription_expired' };
  else if (s.providerIdentity === 'mismatch' || s.providerIdentity === 'not_owned') subscription = { state: 'not_eligible', reason: 'identity_mismatch' };
  else if (s.subscription.state === 'unreadable') subscription = { state: 'unknown' };
  else if (s.subscription.state === 'verified' && s.subscription.verifiedAt) subscription = { state: 'verified', verifiedAt: s.subscription.verifiedAt };
  else if (s.providerIdentity !== 'bound') subscription = { state: 'not_yet_verifiable', reason: 'no_account_associated' };
  // CT/G ruling: a mechanism exists (Super Admin seat evidence) - an associated but unverified account has NO seat
  // record yet (or a revoked one); the next action is the Super Admin's
  else subscription = { state: 'not_yet_verifiable', reason: 'seat_not_recorded' };
  return { association, subscription };
}
