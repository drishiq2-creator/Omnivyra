/**
 * Sales Navigator ONBOARDING - the typed contract between the onboarding checklist (Agent A, round 32 A1) and the
 * account-association / subscription-eligibility work (Agent B, round 32 package B).
 *
 * The checklist never invents a signal. Where a server signal does not exist yet it shows "Not yet verifiable" with
 * the reason below, and the step stays CLOSED (unverified fails closed: owner brief section 5).
 *
 * HOW AGENT B FILLS THIS: return a `SalesNavAccountReadinessSignal` from the server (for example as
 * `setup.accountReadiness` on GET /api/salesnav/setup) and pass it to <SalesNavOnboardingChecklist accountSignal=...>.
 * Until then the checklist uses ACCOUNT_SIGNAL_NOT_PROVIDED: association is derived from the existing setup.bound
 * read, and subscription eligibility is 'not_yet_verifiable'.
 *
 * SEPARATE CONTROLS (owner brief A4 / section 5): association, subscription eligibility, customer agreement and
 * provider authorisation are four different signals. Nothing in this file may be derived from another: an OAuth
 * identity is not a subscription, a heartbeat is not provider authentication, an accepted agreement is not LinkedIn's
 * permission.
 */

/** Who has to act for a step to move. */
/** walk gap 6 (CT 2026-12-12): 'company_admin' - the company's Company Admin acts (060: attests the team's seats). */
export type OnboardingActor = 'customer' | 'company_admin' | 'omnivyra_admin' | 'external_provider';

export const ACTOR_LABEL: Readonly<Record<OnboardingActor, string>> = Object.freeze({
  customer: 'Your company',
  company_admin: 'Your Company Admin',
  omnivyra_admin: 'Omnivyra',
  external_provider: 'LinkedIn (external provider)',
});

/**
 * Step status. Only 'complete', 'reported' and 'no_blocker_known' let the saved-list submission step open:
 *  - 'reported':         what the extension says about itself (Omnivyra re-checks it on every extension call);
 *  - 'no_blocker_known': the execution engine has no known blocker; the Runtime Control Tower decides at submission.
 */
export type OnboardingStepStatus =
  | 'checking' | 'complete' | 'reported' | 'no_blocker_known'
  | 'action_needed' | 'waiting' | 'unavailable' | 'not_yet_verifiable' | 'unknown';

export const PASSING_STATUSES: ReadonlySet<OnboardingStepStatus> = new Set<OnboardingStepStatus>(['complete', 'reported', 'no_blocker_known']);

export type OnboardingStepId =
  | 'extension' | 'membership' | 'agreement_presented' | 'agreement_accepted' | 'account_association'
  | 'subscription_eligibility' | 'provider_authorisation' | 'execution_engine' | 'submission';

/** A button the checklist can render. The page decides what each kind does (onAction). */
export type OnboardingActionKind = 'check_again' | 'pair_extension' | 'review_agreement' | 'request_admin_acceptance';

export interface OnboardingStep {
  readonly id: OnboardingStepId;
  readonly number: number;
  readonly title: string;
  /** Why the step exists, in one sentence. */
  readonly purpose: string;
  readonly status: OnboardingStepStatus;
  /** What is true now (from server state or the extension's own report - never assumed). */
  readonly detail: readonly string[];
  /** Set whenever the step does not pass: the honest reason. */
  readonly whyUnavailable: string | null;
  /** The next thing to do, in words, or null when nothing is needed. */
  readonly nextAction: string | null;
  readonly actor: OnboardingActor;
  readonly action: { readonly kind: OnboardingActionKind; readonly label: string } | null;
  readonly mandatory: boolean;
}

// -- Agent B contract ---------------------------------------------------------------------------------------------

/** Authorised Sales Navigator account association for THIS user in THIS company. */
export type SalesNavAccountAssociation =
  | { readonly state: 'associated'; readonly accountLabel: string | null }
  | { readonly state: 'not_associated' }
  /** The association exists but may not be used. */
  | { readonly state: 'refused'; readonly reason: 'revoked' | 'expired' | 'disconnected' | 'departed_member' | 'identity_mismatch' }
  /** Association reads a LinkedIn page, so it is off while the legal/provider stop is active. */
  | { readonly state: 'unavailable_legal_stop' }
  /** No server signal yet (Agent B has not provided one): derive nothing, show "Not yet verifiable". */
  | { readonly state: 'not_yet_verifiable'; readonly reason: NotYetVerifiableReason }
  /** The read did not answer. Never "not associated". */
  | { readonly state: 'unknown' };

/** Sales Navigator SUBSCRIPTION eligibility of the associated account. Unverified is closed. */
export type SalesNavSubscriptionEligibility =
  | { readonly state: 'verified'; readonly verifiedAt: string }
  | { readonly state: 'not_eligible'; readonly reason: 'free_account' | 'subscription_expired' | 'identity_mismatch' | 'consent_withdrawn' }
  | { readonly state: 'not_yet_verifiable'; readonly reason: NotYetVerifiableReason }
  | { readonly state: 'unknown' };

export type NotYetVerifiableReason =
  /** There is no supported, authorised way to check this yet (no provider-approved mechanism). */
  | 'no_supported_mechanism'
  /** A mechanism exists (Super Admin seat evidence) but no current seat record is on file for this account. */
  | 'seat_not_recorded'
  /** Checking would read a LinkedIn page, which the legal/provider stop forbids. */
  | 'legal_stop'
  /** Nothing to check until an account is associated. */
  | 'no_account_associated'
  /** The server does not report this signal yet. */
  | 'signal_not_provided';

export interface SalesNavAccountReadinessSignal {
  readonly association: SalesNavAccountAssociation;
  readonly subscription: SalesNavSubscriptionEligibility;
}

/**
 * The default until Agent B provides a server signal: association falls back to the existing setup.bound read (in
 * onboardingSteps.ts), and subscription eligibility is not yet verifiable.
 */
export const ACCOUNT_SIGNAL_NOT_PROVIDED: SalesNavAccountReadinessSignal = Object.freeze({
  association: Object.freeze({ state: 'not_yet_verifiable', reason: 'signal_not_provided' }) as SalesNavAccountAssociation,
  subscription: Object.freeze({ state: 'not_yet_verifiable', reason: 'no_supported_mechanism' }) as SalesNavSubscriptionEligibility,
});
