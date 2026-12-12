/**
 * Sales Navigator ACCOUNT ELIGIBILITY - the signal READ for the request page (round 32, Agent B; owner brief 5 + 6).
 *
 * Gathers the nine separate signals of accountEligibility.ts from the EXISTING sources, read-only, tenant-scoped by the
 * VERIFIED organization and user, and never throwing (a failed read is 'unreadable', never "no"):
 *   membership        extensionMembershipService (active role + active company, no platform bypass)
 *   linkedinOAuth     social_accounts (company, user, platform linkedin, active) - REPORTED ONLY
 *   providerIdentity  THE binding port (memberBinding.ts) for THIS user
 *   subscription      the SubscriptionVerifier port: seatEvidenceSubscriptionPort (Agent C's seat-evidence read)
 *   chromeSession     sessionAvailability.eligibilityFor (interactive) for THIS user + member, then the server
 *                     revocation watermark (extensionSessionRevocation.ts): a heartbeat at/before the watermark is
 *                     a REVOKED session, whatever its age
 *   managed browser   sessionAvailability.playwrightEligibilityFor (worker + the user's own rpa_sessions row + #17)
 *   agreement         TPIG through the existing adapter (tpigSalesNavGovernance), given an open provider gate
 *   provider auth     gate.salesNavLegalCleared per engine (the strict env read)
 *   integration       the tenant flags + notice (salesNavRouteGate evaluated PAST the legal switch - reported only; the
 *                     real gate still runs with the real switch) + company suspension (membership ORG_INACTIVE)
 *   allowance         store.allowanceStatusToday (20270316000050 salesnav_allowance_status) - the limits the server
 *                     will actually grant, with the refusal reason; never resolveDailyCap
 * The member id, session references and user ids never leave this module in the view.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { tpigSalesNavGovernance } from '../automationControlPlane/governanceTpig';
import { supabaseRevocationPorts, type RevocationPorts } from '../extensionSessionRevocation';
import {
  eligibilityFor, playwrightEligibilityFor, type SessionAvailabilityDeps,
} from '../sessionAvailability/sessionAvailability';
import {
  AUTHORISED_SUBSCRIPTION_MECHANISMS, evaluateRequestReadiness, toAccountReadinessSignal, UNVERIFIED_SUBSCRIPTION,
  type AgreementSignal, type AllowanceView, type ChromeSessionSignal, type IntegrationSignal, type ManagedSessionSignal,
  type MembershipSignal, type OAuthSignal, type RequestReadiness, type SalesNavEligibilitySignals,
} from './accountEligibility';
import { extensionMembershipSignal, type MembershipReader, type SubscriptionVerifier } from './accountEligibilityGate';
import { salesNavAgreementGateClass, type SalesNavGateDecision } from './contract';
import { normaliseSeatEvidence, seatEvidenceSubscriptionPort } from './seatEvidence';
import { salesNavLegalCleared, salesNavLegalSwitch, salesNavRouteGate } from './gate';
import { activeExtensionBinding, type ExtensionMemberBindingPort } from './memberBinding';
import { allowanceStatusToday, type SalesNavStoreDeps } from './store';
import { allowanceAfterCurrency } from './allowanceDisplay';

export interface SalesNavEligibilityView {
  readonly signals: SalesNavEligibilitySignals;
  readonly readiness: RequestReadiness;
  /** null = could not be read (or no account is associated): never "plenty". */
  readonly allowance: AllowanceView | null;
  /** Agent A's onboarding contract (SalesNavAccountReadinessSignal). */
  readonly accountReadiness: ReturnType<typeof toAccountReadinessSignal>;
  /** How a subscription could be verified today: 'none' until an authorised mechanism exists. */
  readonly subscriptionVerification: { readonly mechanism: 'none' | 'authorised' };
  /** A per-run quantity limit is not stored on the run yet (no run column): the run reads up to the daily allowance. */
  readonly quantityLimit: 'not_supported';
}

export interface EligibilityReadDeps {
  readonly table?: (n: string) => any;
  readonly now?: () => Date;
  readonly env?: Record<string, string | undefined>;
  readonly binding?: ExtensionMemberBindingPort;
  readonly store?: SalesNavStoreDeps;
  readonly membership?: MembershipReader;
  readonly subscription?: SubscriptionVerifier;
  readonly authorisedMechanisms?: readonly string[];
  readonly oauth?: (organizationId: string, userId: string) => Promise<OAuthSignal>;
  readonly availability?: SessionAvailabilityDeps;
  readonly revocation?: RevocationPorts;
  readonly agreement?: (organizationId: string, userId: string) => Promise<AgreementSignal>;
  readonly gate?: typeof salesNavRouteGate;
  readonly chrome?: (i: { organizationId: string; userId: string; memberId: string }) => Promise<ChromeSessionSignal>;
  readonly managed?: (i: { organizationId: string; userId: string; memberId: string }) => Promise<ManagedSessionSignal>;
}

const safe = async <T>(f: () => Promise<T>, fallback: T): Promise<T> => { try { return await f(); } catch { return fallback; } };

/** social_accounts: is there an ACTIVE LinkedIn OAuth connection for this user in this company? Reported only. */
export function socialAccountsOAuth(table: (n: string) => any = ownedDbTable): (org: string, user: string) => Promise<OAuthSignal> {
  return async (org, user) => safe(async () => {
    const r = await table('social_accounts').select('id').eq('company_id', org).eq('user_id', user)
      .eq('platform', 'linkedin').eq('is_active', true).limit(1);
    if (!r || r.error || !Array.isArray(r.data)) return 'unreadable' as const;
    return r.data.length ? 'connected' as const : 'not_connected' as const;
  }, 'unreadable' as const);
}

/** TPIG's answer for Sales Navigator, given an OPEN provider gate (so the agreement is read on its own). */
export async function tpigAgreementSignal(organizationId: string, userId: string): Promise<AgreementSignal> {
  return safe(async () => {
    const d = await tpigSalesNavGovernance()({ organizationId, initiatedBy: userId }, 'extension', { allowed: true, reason: 'cleared' });
    return agreementFromReason(d);
  }, 'unreadable' as const);
}

export function agreementFromReason(d: SalesNavGateDecision | null | undefined): AgreementSignal {
  if (d && d.allowed === true) return 'accepted';
  const r = typeof d?.reason === 'string' ? d.reason : '';
  if (r === 'tpig_agreement:not_evaluated') return 'not_evaluated';
  if (r === 'tpig_agreement:unreadable' || !r) return 'unreadable';
  if (r === 'tpig_agreement:withdrawn') return 'withdrawn';
  if (r === 'tpig_agreement:superseded' || r === 'tpig_agreement:text_changed') return 'superseded';
  return 'pending';
}

export function integrationFromGate(g: SalesNavGateDecision | null): IntegrationSignal {
  if (!g) return 'unreadable';
  if (g.allowed === true) return 'enabled';
  const r = String(g.reason ?? '');
  if (r.startsWith('tenant_flag_off')) return 'not_enabled';
  // P2 (CT D1): the SN agreement - accept (again) is the customer's; G S3: a decided Omnivyra-owned refusal is
  // agreement_unavailable (never collapsed into 'unreadable'); only a read failure is 'unreadable'
  const agreement = salesNavAgreementGateClass(r);
  if (agreement === 'not_accepted' || agreement === 'changed') return 'notice_not_accepted';
  if (agreement === 'unavailable') return 'agreement_unavailable';
  if (r === 'notice_not_final') return 'notice_not_final';     // CT ruling: the notice itself is not final
  return 'unreadable';
}

const CHROME_FROM_REASON: Record<string, ChromeSessionSignal> = {
  no_live_session: 'not_connected', session_user_mismatch: 'not_connected', not_fresh_for_mode: 'stale',
  product_not_salesnav: 'wrong_product', member_mismatch: 'identity_mismatch', membership_revoked: 'membership_revoked',
  token_expiring: 'stale', token_expiry_unknown: 'stale',
};

/** The user's own Sales Navigator extension session, with the server revocation watermark applied. */
async function chromeSignal(i: { organizationId: string; userId: string; memberId: string }, deps: EligibilityReadDeps, table: (n: string) => any): Promise<ChromeSessionSignal> {
  const e = await eligibilityFor({ ...i, mode: 'interactive' }, { table, now: deps.now, binding: deps.binding, store: deps.store, ...(deps.availability ?? {}) });
  if (e.eligible !== true) return CHROME_FROM_REASON[e.reason] ?? 'unreadable';
  const seen = e.session.lastSeenAt ? Date.parse(e.session.lastSeenAt) : NaN;
  if (!Number.isFinite(seen)) return 'unreadable';
  const ports = deps.revocation ?? supabaseRevocationPorts(table);
  const [w, u] = await Promise.all([
    ports.strongestWatermark(i.organizationId, i.userId, 'salesnav').catch(() => 'unreadable' as const),
    ports.userRevokedAfter(i.userId).catch(() => 'unreadable' as const),
  ]);
  if (w === 'unreadable' || u === 'unreadable' || u === 'no_user') return 'unreadable';
  // the last heartbeat came from a token the server has since revoked (revocation wins ties, as in the middleware)
  if ((typeof w === 'number' && seen <= w) || (typeof u === 'number' && seen <= u)) return 'revoked';
  return 'ready';
}

const MANAGED_FROM_REASON: Record<string, ManagedSessionSignal> = {
  rpa_login_disabled: 'login_disabled', session_login_disabled: 'login_disabled', worker_unavailable: 'worker_unavailable',
  session_no_session: 'no_session', session_unavailable: 'no_session', session_session_invalid: 'session_invalid',
};

async function managedSignal(i: { organizationId: string; userId: string; memberId: string }, deps: EligibilityReadDeps, table: (n: string) => any): Promise<ManagedSessionSignal> {
  const r = await playwrightEligibilityFor(i, { table, ...(deps.availability ?? {}) });
  if (r.eligible === true) return 'ready';
  return MANAGED_FROM_REASON[r.reason] ?? 'unreadable';
}

/** THE read (never throws). `userId` is the VERIFIED caller; only THAT user's binding and sessions are read. */
export async function readSalesNavEligibility(
  input: { organizationId: string; userId: string | null }, deps: EligibilityReadDeps = {},
): Promise<SalesNavEligibilityView> {
  const org = input.organizationId;
  const user = typeof input.userId === 'string' && input.userId ? input.userId : null;
  const table = deps.table ?? deps.store?.table ?? ownedDbTable;
  const store: SalesNavStoreDeps = { ...(deps.store ?? {}), table, ...(deps.now ? { now: deps.now } : {}) };
  const now = (deps.now ?? (() => new Date()))();
  const env = deps.env ?? process.env;
  const providerAuthorisation = {
    extension: safeSync(() => salesNavLegalCleared('extension', env)),
    playwright: safeSync(() => salesNavLegalCleared('rpa', env)),
  };

  let membership: MembershipSignal = 'unreadable';
  let identity: SalesNavEligibilitySignals['providerIdentity'] = 'unreadable';
  let member: string | null = null;
  let oauth: OAuthSignal = 'not_checked';
  let agreement: AgreementSignal = 'unreadable';
  let integration: IntegrationSignal = 'unreadable';
  if (user) {
    const ctx = { organizationId: org, initiatedBy: user };
    // the flags + notice past the legal switch: reported only (the real gate runs with the real env everywhere else)
    const pastLegal = { ...env, [salesNavLegalSwitch('extension')]: 'true' };
    const [m, o, a, g] = await Promise.all([
      safe(() => (deps.membership ?? extensionMembershipSignal)(user, org), 'unreadable' as MembershipSignal),
      safe(() => (deps.oauth ?? socialAccountsOAuth(table))(org, user), 'unreadable' as OAuthSignal),
      safe(() => (deps.agreement ?? tpigAgreementSignal)(org, user), 'unreadable' as AgreementSignal),
      safe(() => (deps.gate ?? salesNavRouteGate)(ctx, 'extension', { env: pastLegal }), null as SalesNavGateDecision | null),
    ]);
    membership = m; oauth = o; agreement = a;
    integration = membership === 'company_inactive' ? 'suspended' : integrationFromGate(g);
    const b = await safe(() => (deps.binding ?? activeExtensionBinding).memberFor(org, user, store), 'unreadable' as const);
    identity = b === 'unreadable' ? 'unreadable' : b ? 'bound' : 'unbound';
    member = typeof b === 'string' && b !== 'unreadable' ? b : null;
  }

  let subscription = UNVERIFIED_SUBSCRIPTION;
  let chrome: ChromeSessionSignal = identity === 'unreadable' ? 'unreadable' : 'account_not_associated';
  let managed: ManagedSessionSignal = identity === 'unreadable' ? 'unreadable' : 'no_session';
  let allowance: AllowanceView | null = null;
  if (user && member) {
    const i = { organizationId: org, userId: user, memberId: member };
    const [s, c, p, used0] = await Promise.all([
      safe(() => (deps.subscription ?? seatEvidenceSubscriptionPort(store)).readMemberSubscriptionEligibility(org, member as string), { state: 'unreadable' as const }),
      safe(() => (deps.chrome ? deps.chrome(i) : chromeSignal(i, deps, table)), 'unreadable' as ChromeSessionSignal),
      safe(() => (deps.managed ? deps.managed(i) : managedSignal(i, deps, table)), 'unreadable' as ManagedSessionSignal),
      safe(() => allowanceStatusToday(org, member as string, store), 'unreadable' as const),
    ]);
    subscription = normaliseSeatEvidence(s, now, deps.authorisedMechanisms);
    chrome = c; managed = p;
    // Owner brief §7: the allowance after the SAME seat / agreement currency check the run gate applies, using the
    // adapter answer read above (s): a lapsed attestation shows 0 + 'attestation_agreement_lapsed', an unanswerable one
    // shows no allowance at all.
    const used = allowanceAfterCurrency(used0, s);
    if (used !== 'unreadable') {
      // C's numbers, exactly as /status reports them: the strictest of the account's and the company's remaining
      const memberRemaining = Math.max(0, used.memberAllowance - used.memberConsumed);
      const companyRemaining = Math.max(0, used.companyAllowance - used.companyConsumed);
      allowance = {
        dailyLimit: used.memberAllowance, usedToday: used.memberConsumed, remaining: Math.min(memberRemaining, companyRemaining),
        companyCap: used.companyAllowance, companyRemaining, refusal: used.refusal,
      };
    }
  }

  const signals: SalesNavEligibilitySignals = {
    omnivyraUser: user ? 'present' : 'missing', companyMembership: membership, linkedinOAuth: oauth,
    providerIdentity: identity, subscription, chromeSession: chrome, managedBrowserSession: managed, agreement,
    providerAuthorisation, integration,
  };
  const legalStop = !providerAuthorisation.extension && !providerAuthorisation.playwright;
  return {
    signals,
    readiness: evaluateRequestReadiness(signals, allowance),
    allowance,
    accountReadiness: toAccountReadinessSignal(signals, legalStop),
    subscriptionVerification: { mechanism: (deps.authorisedMechanisms ?? AUTHORISED_SUBSCRIPTION_MECHANISMS).length ? 'authorised' : 'none' },
    quantityLimit: 'not_supported',
  };
}

function safeSync(f: () => boolean): boolean { try { return f() === true; } catch { return false; } }
