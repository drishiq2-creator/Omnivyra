/**
 * Sales Navigator ACCOUNT ELIGIBILITY GATE (round 32, owner brief section 5; Agent B).
 *
 * The account-level decision (accountEligibility.accountRefusal: user -> membership NOW -> the user's OWN bound member
 * -> Sales Navigator subscription) as an EXTRA step of THE execution governance (executionGovernance.ts):
 *
 *   open  <=>  provider route gate open (legal switch -> tenant flags -> notice)
 *         AND  TPIG agreement allowed (withdrawn consent closes here: 'tpig_agreement:withdrawn')
 *         AND  this gate: the account is eligible.
 *
 * Because the governance is evaluated at submission AND at every execution step (lease claim/renew, /next, /pages,
 * resume, the worker dispatcher), an unverified, expired or free subscription, a departed member or a missing
 * binding stops provider operations on every path - not only on the web form.
 *
 * It never relaxes an earlier step: a closed provider gate or TPIG decision is returned unchanged and this gate is not
 * consulted. Refusals are 'account_eligibility:<AccountRefusal>'; a failed read is 'account_eligibility:unreadable'
 * (executionGovernance classifies ':unreadable' as a read failure - refused, nothing written).
 *
 * Subscription verification (CT/G ruling, integration 2026-12-04): the default port is seatEvidenceSubscriptionPort -
 * a thin adapter over Agent C's readMemberSubscriptionEligibility (Super Admin seat evidence). No record, a revoked
 * record or a malformed one is never 'verified'; the gate stays CLOSED for them (fails closed, shown honestly).
 *
 * G C-1 (review of ddec72542): WHICH member. Where a run exists the caller puts the RUN's member on the context
 * (GovernedContext.runMemberId: lease claim/renew, /next, /pages, resume, the worker dispatcher; the submission puts
 * the member it resolved). The gate then requires THIS user, in THIS company, to have bound exactly that member
 * (else 'member_not_owned') and reads THAT member's subscription eligibility - so a rebind mid-run never lets an old
 * run continue under the new member's eligibility. Without a run member it falls back to the bound member.
 * ONE source for the subscription: MemberSubscriptionEligibilityPort.readMemberSubscriptionEligibility(org, member),
 * so Agent C's per-account eligibility record can back it later without changing this gate.
 */
import type { SalesNavCallerContext, SalesNavGateDecision, SalesNavTransport } from './contract';
import {
  accountRefusal, type MembershipSignal, type SubscriptionEvidence, type SubscriptionSignal,
} from './accountEligibility';
import { canonicalMemberId } from './contract';
import { activeExtensionBinding, type ExtensionMemberBindingPort } from './memberBinding';
import { normaliseSeatEvidence, seatEvidenceSubscriptionPort } from './seatEvidence';
import type { SalesNavStoreDeps } from './store';

/** THE one read of a member's Sales Navigator subscription eligibility (an authorised mechanism; none exists today). */
export interface MemberSubscriptionEligibilityPort {
  readMemberSubscriptionEligibility(organizationId: string, memberId: string): Promise<SubscriptionEvidence>;
}
/** The earlier name of the port (kept for readers). */
export type SubscriptionVerifier = MemberSubscriptionEligibilityPort;
/**
 * A port that answers 'unverified' for everyone (tests / an explicit opt-out). NOT the production default any more:
 * CT/G ruling (integration 2026-12-04) - the default is seatEvidenceSubscriptionPort(store), i.e. Agent C's
 * readMemberSubscriptionEligibility over salesnav_account_eligibility (no record = unverified, fail closed).
 */
export const NO_SUBSCRIPTION_VERIFIER: MemberSubscriptionEligibilityPort = {
  readMemberSubscriptionEligibility: async () => ({ state: 'unverified', mechanism: null }),
};

/** A governance context that may name the RUN's member (G C-1). Structurally a SalesNavCallerContext. */
export type GovernedContext = SalesNavCallerContext & { readonly runMemberId?: string | null };

/** Membership + company state NOW, as a signal (structurally extensionMembershipService's decision). */
export type MembershipReader = (userId: string, organizationId: string) => Promise<MembershipSignal>;

/** TenantGuard denial reasons that are about the COMPANY, not the person (ORG_INACTIVE / ORG_NOT_FOUND). */
const COMPANY_REASONS = new Set(['ORG_INACTIVE', 'ORG_NOT_FOUND']);

/** THE extension membership rule (active role + active company, no platform bypass) as a signal. Lazy import. */
export const extensionMembershipSignal: MembershipReader = async (userId, organizationId) => {
  try {
    const m = await import('../extensionMembershipService');
    const d = await m.checkExtensionMembership(userId, organizationId, { explainPlatformAdmin: false });
    if (d.ok === true) return 'active';
    if (d.outcome === 'unavailable') return 'unreadable';
    return COMPANY_REASONS.has(String(d.reason)) ? 'company_inactive' : 'departed';
  } catch {
    return 'unreadable';
  }
};

export interface AccountGateDeps {
  readonly membership?: MembershipReader;
  readonly binding?: ExtensionMemberBindingPort;
  readonly store?: SalesNavStoreDeps;
  readonly subscription?: MemberSubscriptionEligibilityPort;
  /** Tests only: the authorised mechanisms (default: AUTHORISED_SUBSCRIPTION_MECHANISMS, empty). */
  readonly authorisedMechanisms?: readonly string[];
  readonly now?: () => Date;
}

export type AccountGateAnswer =
  | { readonly eligible: true; readonly memberId: string; readonly subscription: SubscriptionSignal }
  | { readonly eligible: false; readonly reason: string; readonly subscription: SubscriptionSignal | null };

/** The account decision for (company, user). Never throws; anything unexpected is 'unreadable'. */
export async function checkAccountEligibility(
  organizationId: string, userId: string | null, deps: AccountGateDeps = {}, runMemberId: string | null = null,
): Promise<AccountGateAnswer> {
  try {
    if (typeof userId !== 'string' || !userId) return { eligible: false, reason: 'user_unknown', subscription: null };
    const membership = await (deps.membership ?? extensionMembershipSignal)(userId, organizationId).catch(() => 'unreadable' as const);
    let identity: 'bound' | 'unbound' | 'not_owned' | 'unreadable' = 'unreadable';
    let member: string | null = null;
    if (membership === 'active') {
      const m = await (deps.binding ?? activeExtensionBinding).memberFor(organizationId, userId, deps.store ?? {}).catch(() => 'unreadable' as const);
      // CT/G ruling: canonical member ids on B's side (a decorated / differently-cased id is the same member or none)
      const bound = typeof m === 'string' && m !== 'unreadable' ? canonicalMemberId(m) ?? m : null;
      const runMember = typeof runMemberId === 'string' && runMemberId ? canonicalMemberId(runMemberId) ?? runMemberId : null;
      if (m === 'unreadable') identity = 'unreadable';
      // G C-1: the RUN's member must be the one THIS user has bound here; its own eligibility is what is read
      else if (runMember) { if (bound === runMember) { identity = 'bound'; member = runMember; } else identity = 'not_owned'; }
      else if (bound) { identity = 'bound'; member = bound; } else identity = 'unbound';
    }
    let subscription: SubscriptionSignal | null = null;
    if (member) {
      const raw = await (deps.subscription ?? seatEvidenceSubscriptionPort(deps.store ?? {})).readMemberSubscriptionEligibility(organizationId, member)
        .catch(() => ({ state: 'unreadable' as const }));
      subscription = normaliseSeatEvidence(raw, (deps.now ?? (() => new Date()))(), deps.authorisedMechanisms);
    }
    const refusal = accountRefusal({
      omnivyraUser: 'present', companyMembership: membership, providerIdentity: identity,
      subscription: subscription ?? { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null },
    });
    if (refusal) return { eligible: false, reason: refusal, subscription };
    return { eligible: true, memberId: member as string, subscription: subscription as SubscriptionSignal };
  } catch {
    return { eligible: false, reason: 'unreadable', subscription: null };
  }
}

/** A refusal that is a failed READ (classified ':unreadable' so the governance treats it as unreadable, not decided). */
const READ_FAILURES = new Set(['unreadable', 'membership_unreadable', 'identity_unreadable', 'subscription_unreadable']);

type Governance = (ctx: SalesNavCallerContext, transport: SalesNavTransport, gate: SalesNavGateDecision) => Promise<SalesNavGateDecision>;

/**
 * Compose the account gate AFTER `inner` (TPIG). Structurally executionGovernance.SalesNavGovernance. Never throws.
 */
export function withAccountEligibility(inner: Governance, deps: AccountGateDeps = {}): Governance {
  return async (ctx, transport, gate) => {
    let d: SalesNavGateDecision;
    try { d = await inner(ctx, transport, gate); } catch { d = { allowed: false, reason: 'tpig_agreement:unreadable' }; }
    if (!d || d.allowed !== true) return d ?? { allowed: false, reason: 'tpig_agreement:unreadable' };
    const a = await checkAccountEligibility(ctx?.organizationId, ctx?.initiatedBy ?? null, deps, (ctx as GovernedContext)?.runMemberId ?? null);
    if (a.eligible === true) return d;
    return { allowed: false, reason: `account_eligibility:${READ_FAILURES.has(a.reason) ? 'unreadable' : a.reason}` };
  };
}
