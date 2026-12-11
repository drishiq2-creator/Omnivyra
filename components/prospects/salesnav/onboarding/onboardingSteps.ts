/**
 * Sales Navigator ONBOARDING - the nine-step checklist (round 32 A1). PURE: it decides nothing on its own, it only
 * translates what the server (and the extension, about itself) already said into steps a customer can act on.
 *
 * Sources (all existing; no new server read):
 *   - the extension's own status report (requestProductExtensionStatus('salesnav')) - step 1;
 *   - GET /api/salesnav/setup (requireTenantAccess = live membership; setup.readiness from
 *     backend/services/salesNav/readiness.ts; setup.acked / setup.ack = the LinkedIn notice; setup.bound) - steps 2, 5, 7, 8;
 *   - GET /api/integration-governance/agreements (TPIG catalogue view + the central TPIG decision for
 *     salesnav:linkedin_sales_navigator + the server's Company Admin answer) - steps 3, 4;
 *   - the Agent B account signal (readinessTypes.ts), or ACCOUNT_SIGNAL_NOT_PROVIDED - steps 5, 6.
 *
 * Rules:
 *  - a read that did not answer is 'unknown' ("Couldn't check"), never "not done";
 *  - customer agreement, account association, subscription eligibility and provider authorisation are SEPARATE: no
 *    step is derived from another (acceptance never satisfies provider authorisation);
 *  - the saved-list submission step passes ONLY when every mandatory step before it passes. Even then the server
 *    re-checks everything at submission (salesNavRouteGate + TPIG + Control Tower); this checklist opens nothing.
 */
import type { ProductExtensionStatus } from '@/hooks/useExtensionBridge';
import type { SalesNavReadinessReason, SalesNavSetup } from '../salesNavClient';
import {
  ACCOUNT_SIGNAL_NOT_PROVIDED, type NotYetVerifiableReason, type OnboardingActor, type OnboardingStep,
  type OnboardingStepId, type OnboardingStepStatus, PASSING_STATUSES, type SalesNavAccountReadinessSignal,
} from './readinessTypes';

// -- inputs -------------------------------------------------------------------------------------------------------

export type SetupState =
  | { readonly state: 'loading' }
  /** The tenant guard refused (403): the user is not an active member of this company. */
  | { readonly state: 'not_member' }
  /** Any other failure: we could not read it. */
  | { readonly state: 'unreadable' }
  | { readonly state: 'ok'; readonly setup: SalesNavSetup };

/** The TPIG catalogue view of the Sales Navigator agreement (pages/api/integration-governance/agreements.ts). */
export interface SnAgreementView {
  readonly agreementId: string;
  readonly version: string;
  readonly status: 'approved' | 'draft';
  readonly title: string;
  /** null unless approved and not a placeholder (the server withholds it). */
  readonly text: string | null;
  readonly textSha256: string | null;
  readonly scopes: readonly string[];
  readonly placeholder?: boolean;
}

export interface SnDecisionView {
  readonly allowed: boolean;
  readonly state: string;
  readonly agreementVersion: string | null;
  readonly acceptedVersion: string | null;
  readonly consentRecordId: string | null;
  readonly acceptedAt: string | null;
  readonly graceEndsAt: string | null;
  readonly missingScopes: readonly string[];
}

export type GovernanceState =
  | { readonly surface: 'loading' }
  /** The TPIG routes answered 404: TPIG_ACCEPTANCE_ENABLED is not 'true' in this environment. */
  | { readonly surface: 'disabled' }
  | { readonly surface: 'unreadable' }
  | {
    readonly surface: 'enabled';
    /** false = the ledger read did not answer. */
    readonly readable: boolean;
    /** The server's answer (isTenantCompanyAdmin); null = it could not tell. */
    readonly isCompanyAdmin: boolean | null;
    readonly agreement: SnAgreementView | null;
    readonly decision: SnDecisionView | null;
  };

export interface OnboardingInput {
  readonly companyId: string;
  /** null = still checking. */
  readonly extension: ProductExtensionStatus | null;
  readonly setup: SetupState;
  readonly governance: GovernanceState;
  /** Agent B's server signal; undefined = not provided yet (ACCOUNT_SIGNAL_NOT_PROVIDED). */
  readonly account?: SalesNavAccountReadinessSignal;
  /** The page's (display-only) role. The server's answer wins when it has one. */
  readonly isCompanyAdmin: boolean;
  /**
   * CT gap E-2: the signed-in Omnivyra user's id. An extension session of ANOTHER user of this company is not this
   * user's session. Absent / not comparable = only the company is checked (never a made-up mismatch).
   */
  readonly currentUserId?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CT gap E-2: is the extension's session the signed-in user's own? 'unknown' whenever either id is absent or not a
 * user id (the page's legacy display sentinels such as 'legacy_super_admin'), so it never invents a mismatch.
 */
export function sameOmnivyraUser(extensionUserId: unknown, currentUserId: unknown): 'same' | 'different' | 'unknown' {
  if (typeof extensionUserId !== 'string' || typeof currentUserId !== 'string') return 'unknown';
  if (!UUID_RE.test(extensionUserId) || !UUID_RE.test(currentUserId)) return 'unknown';
  return extensionUserId.toLowerCase() === currentUserId.toLowerCase() ? 'same' : 'different';
}

// -- words --------------------------------------------------------------------------------------------------------

/** Fixed words for the server's closed reason set (readiness.ts) - the same words as the readiness panel. */
export const ENGINE_REASON_TEXT: Record<SalesNavReadinessReason, string> = {
  legal_not_cleared: "Omnivyra has not completed its legal review of LinkedIn's terms for this use.",
  tenant_flag_off: 'Sales Navigator is not switched on for your company.',
  notice_not_accepted: 'Your company has not accepted the Sales Navigator agreement.',
  notice_not_final: "The Sales Navigator agreement is still awaiting Omnivyra's legal approval, so it cannot be relied on yet.",
  gate_not_checked: "Omnivyra couldn't check whether this is enabled right now.",
  governance_off: "Omnivyra's integration-agreement controls are not switched on yet.",
  provider_agreement_draft: 'The Sales Navigator integration agreement is still a draft awaiting legal review.',
  provider_agreement_unavailable: 'No Sales Navigator integration agreement is available yet.',
  browser_login_disabled: "Signing LinkedIn in to Omnivyra's managed browser is switched off until secure session storage is enabled.",
};
const REASON_ACTOR: Record<SalesNavReadinessReason, OnboardingActor> = {
  legal_not_cleared: 'external_provider', tenant_flag_off: 'omnivyra_admin', notice_not_accepted: 'customer', notice_not_final: 'omnivyra_admin',
  gate_not_checked: 'omnivyra_admin', governance_off: 'omnivyra_admin', provider_agreement_draft: 'omnivyra_admin',
  provider_agreement_unavailable: 'omnivyra_admin', browser_login_disabled: 'omnivyra_admin',
};

export const STATUS_LABEL: Record<OnboardingStepStatus, string> = {
  checking: 'Checking…', complete: 'Done', reported: 'Reported by extension', no_blocker_known: 'No known blocker',
  action_needed: 'Action needed', waiting: 'Waiting', unavailable: 'Not available', not_yet_verifiable: 'Not yet verifiable',
  unknown: "Couldn't check",
};

const NOT_YET_VERIFIABLE_TEXT: Record<NotYetVerifiableReason, string> = {
  seat_not_recorded: 'Omnivyra has no Sales Navigator seat on record for this account (a LinkedIn sign-in does not prove a subscription). Until an Omnivyra Super Admin records the seat, submission stays closed.',
  no_supported_mechanism: 'Omnivyra cannot yet verify a Sales Navigator subscription. A LinkedIn sign-in does not prove one, and there is no approved way to check it yet, so submission stays closed.',
  legal_stop: 'Checking this would read a LinkedIn page, which stays off until LinkedIn permission and Omnivyra\'s legal clearance are in place.',
  no_account_associated: 'There is nothing to check until a Sales Navigator account is associated.',
  signal_not_provided: 'Omnivyra does not report this yet, so it is treated as not verified.',
};

const FAILED_ASSOCIATION_TEXT: Record<'revoked' | 'expired' | 'disconnected' | 'departed_member' | 'identity_mismatch', string> = {
  revoked: 'The Sales Navigator account association was revoked.',
  expired: 'The Sales Navigator account session expired.',
  disconnected: 'The Sales Navigator account is disconnected.',
  departed_member: 'The person who associated this account is no longer an active member of this company.',
  identity_mismatch: 'The Sales Navigator account in the browser is not the one associated with you.',
};
const NOT_ELIGIBLE_TEXT: Record<'free_account' | 'subscription_expired' | 'identity_mismatch' | 'consent_withdrawn', string> = {
  free_account: 'This LinkedIn account has no Sales Navigator subscription. Free LinkedIn accounts cannot be used.',
  subscription_expired: 'The Sales Navigator subscription on this account has ended.',
  identity_mismatch: 'The Sales Navigator account checked is not the account associated with you.',
  consent_withdrawn: "Your company's agreement was withdrawn, so this account is no longer eligible.",
};

const MEMBERSHIP_STOP_CODES = new Set(['MEMBERSHIP_REMOVED', 'COMPANY_SUSPENDED']);
const NOTICE_FINAL = new Set(['final', 'approved']);

// -- builder ------------------------------------------------------------------------------------------------------

type Draft = Omit<OnboardingStep, 'id' | 'number' | 'title' | 'purpose' | 'mandatory'>;
const pass = (status: OnboardingStepStatus, detail: string[], actor: OnboardingActor, action: Draft['action'] = null): Draft =>
  ({ status, detail, whyUnavailable: null, nextAction: null, actor, action });
const block = (status: OnboardingStepStatus, why: string, next: string | null, actor: OnboardingActor, action: Draft['action'] = null, detail: string[] = []): Draft =>
  ({ status, detail, whyUnavailable: why, nextAction: next, actor, action });
const CHECKING = (actor: OnboardingActor): Draft => block('checking', 'Still checking.', null, actor);

function extensionStep(i: OnboardingInput): Draft {
  const e = i.extension;
  if (e === null) return CHECKING('customer');
  if (!e.detected) {
    return block('action_needed', 'The Omnivyra Sales Navigator extension was not detected in this Chrome profile.',
      'Install the extension in this Chrome profile, then press Check again.', 'customer', { kind: 'check_again', label: 'Check again' });
  }
  // 2026-12-07 (1A): the worker is still restoring its stored session - neutral "Checking", never "not signed in"
  if (e.readable !== true && e.pending === true) {
    return block('checking', 'The extension is still restoring its Omnivyra session. This usually takes a few seconds.',
      'Press Check again if this does not change.', 'customer', { kind: 'check_again', label: 'Check again' });
  }
  if (e.readable !== true) {
    return block('unknown', "The extension answered but couldn't report whether it is signed in.",
      'Reload this tab, then press Check again.', 'customer', { kind: 'check_again', label: 'Check again' });
  }
  if (e.auth.isAuthenticated && e.auth.orgId === i.companyId && sameOmnivyraUser(e.auth.userId, i.currentUserId) === 'different') {
    return block('action_needed', 'The extension is signed in for this company as a different Omnivyra user.',
      'Sign the extension in as yourself.', 'customer', { kind: 'pair_extension', label: 'Sign in the extension as you' });
  }
  if (e.auth.isAuthenticated && e.auth.orgId === i.companyId) {
    return pass('reported', [`The extension${e.version ? ` (version ${e.version})` : ''} reports an Omnivyra session for this company. Omnivyra re-checks it on every call the extension makes.`], 'customer');
  }
  if (e.auth.isAuthenticated) {
    return block('action_needed', 'The extension is signed in for a different company.',
      'Sign the extension in for this company.', 'customer', { kind: 'pair_extension', label: 'Sign in the extension for this company' });
  }
  return block('action_needed', 'The extension is installed but not signed in to Omnivyra.',
    'Sign the extension in to Omnivyra. This does not read anything from LinkedIn.', 'customer', { kind: 'pair_extension', label: 'Sign in the extension' });
}

function membershipStep(i: OnboardingInput, adminView: boolean | null): Draft {
  const s = i.setup;
  if (s.state === 'loading') return CHECKING('customer');
  if (s.state === 'not_member') {
    return block('action_needed', 'You are not an active member of this company.', 'Ask a Company Admin of this company to add you, then reload.', 'customer');
  }
  if (s.state === 'unreadable') {
    return block('unknown', "We couldn't check your membership right now.", 'Reload the page to try again.', 'customer');
  }
  const code = i.extension && i.extension.detected && i.extension.readable === true ? i.extension.signedOut?.code ?? null : null;
  if (code && MEMBERSHIP_STOP_CODES.has(code)) {
    return block('action_needed', code === 'COMPANY_SUSPENDED'
      ? 'The extension stopped because this company is suspended or no longer active.'
      : 'The extension stopped because your access to this company was removed or is no longer active.',
    'Ask a Company Admin to restore access, then sign the extension in again.', 'customer');
  }
  const role = adminView === true
    ? 'You are a Company Admin, so you can accept company agreements.'
    : adminView === false ? 'Only a Company Admin can accept company agreements; you can ask one to.' : null;
  return pass('complete', ['Omnivyra verified that you are an active member of this company.', ...(role ? [role] : [])], 'customer');
}

/** The agreement as the server presents it, or a reason it cannot be presented. */
function presentedStep(i: OnboardingInput): Draft {
  const g = i.governance;
  if (g.surface === 'loading') return CHECKING('omnivyra_admin');
  if (g.surface === 'unreadable') {
    return block('unknown', "We couldn't load the Sales Navigator agreement right now.", 'Reload the page to try again.', 'omnivyra_admin');
  }
  if (g.surface === 'disabled') {
    // The TPIG routes are off here; the setup route still says whether the registered text is approved.
    const pa = i.setup.state === 'ok' ? i.setup.setup.readiness?.customerAgreement?.providerAgreement : undefined;
    if (pa === 'draft') {
      return block('unavailable', 'The Sales Navigator customer agreement is a draft awaiting legal review, so it cannot be shown or accepted yet.',
        'Nothing for you to do yet. Omnivyra will publish the agreement once counsel approves it.', 'omnivyra_admin');
    }
    if (pa === 'approved') {
      return block('unavailable', "Omnivyra's agreement controls are not switched on in this environment yet, so the agreement cannot be shown or accepted here.",
        'Nothing for you to do yet. Omnivyra switches the agreement controls on.', 'omnivyra_admin');
    }
    return block('unavailable', 'No Sales Navigator customer agreement is available yet.', 'Nothing for you to do yet.', 'omnivyra_admin');
  }
  const a = g.agreement;
  if (!a) return block('unavailable', 'No Sales Navigator customer agreement is registered.', 'Nothing for you to do yet.', 'omnivyra_admin');
  if (a.placeholder === true) {
    return block('unavailable', 'The registered Sales Navigator agreement is a placeholder, not agreement text, so it cannot be shown or accepted.',
      'Nothing for you to do yet. Omnivyra will publish the agreement once counsel approves it.', 'omnivyra_admin');
  }
  if (a.status !== 'approved' || !a.text || !a.textSha256) {
    return block('unavailable', 'The Sales Navigator customer agreement is a draft awaiting legal review, so it cannot be shown or accepted yet.',
      'Nothing for you to do yet. Omnivyra will publish the agreement once counsel approves it.', 'omnivyra_admin');
  }
  return pass('complete', [
    `${a.title}: agreement ${a.agreementId}, version ${a.version}, fingerprint ${a.textSha256.slice(0, 12)}…`,
    `Covers: ${a.scopes.length ? a.scopes.join(', ') : 'no listed activities'}.`,
  ], 'customer', { kind: 'review_agreement', label: 'Read the agreement' });
}

function acceptedStep(i: OnboardingInput, presented: Draft, adminView: boolean | null): Draft {
  const g = i.governance;
  if (g.surface === 'loading') return CHECKING('customer');
  if (g.surface === 'unreadable' || (g.surface === 'enabled' && (g.readable === false || g.decision?.state === 'unreadable'))) {
    return block('unknown', "We couldn't check whether your company accepted the agreement.", 'Reload the page to try again.', 'customer');
  }
  if (presented.status !== 'complete' || g.surface !== 'enabled') {
    return block('unavailable', 'The agreement cannot be accepted until Omnivyra can present it (Customer agreement presented).', null, 'omnivyra_admin');
  }
  const d = g.decision;
  if (!d) return block('unknown', "We couldn't check whether your company accepted the agreement.", 'Reload the page to try again.', 'customer');

  const canAccept = adminView === true;
  const acceptAction: Draft['action'] = canAccept
    ? { kind: 'review_agreement', label: 'Review and accept' }
    : { kind: 'request_admin_acceptance', label: 'Ask a Company Admin to accept' };
  const acceptNext = canAccept
    ? 'Read the agreement, confirm your authority, and accept it for your company.'
    : 'Ask a Company Admin of your company to review and accept it.';

  // the LinkedIn notice (restrictionAck) is part of the same consent: required by the Sales Navigator gate
  const setup = i.setup.state === 'ok' ? i.setup.setup : null;
  const noticeFinal = !!setup && NOTICE_FINAL.has(String(setup.ack?.status ?? ''));
  const noticeLine = !setup ? null
    : !noticeFinal ? 'The LinkedIn notice is a draft awaiting legal review, so it cannot be acknowledged yet.'
      : setup.acked === true ? 'Your company has acknowledged the LinkedIn notice.'
        : setup.acked === null ? "We couldn't check the LinkedIn notice acknowledgement."
          : 'Your company has not acknowledged the LinkedIn notice yet.';

  let agreementBlock: Draft | null = null;
  switch (d.state) {
    case 'current':
    case 'current_immaterial_update':
    case 'transition_grace':
      break;
    case 'required':
      agreementBlock = block('action_needed', 'Your company has not accepted the Sales Navigator agreement.', acceptNext, 'customer', acceptAction);
      break;
    case 'withdrawn':
      agreementBlock = block('action_needed', `Your company withdrew its acceptance${d.acceptedVersion ? ` of version ${d.acceptedVersion}` : ''}. A new acceptance is needed.`, acceptNext, 'customer', acceptAction);
      break;
    case 'superseded':
      agreementBlock = block('action_needed', `Version ${d.agreementVersion ?? 'a newer version'} replaces the version your company accepted (${d.acceptedVersion ?? 'unknown'}). A new acceptance is needed.`, acceptNext, 'customer', acceptAction);
      break;
    case 'text_changed':
      agreementBlock = block('action_needed', 'The agreement wording changed since your company accepted it. A new acceptance is needed.', acceptNext, 'customer', acceptAction);
      break;
    case 'scope_not_accepted':
      agreementBlock = block('action_needed', `Your company's acceptance does not cover: ${d.missingScopes.join(', ')}. A new acceptance is needed.`, acceptNext, 'customer', acceptAction);
      break;
    default:
      agreementBlock = block('unavailable', 'The Sales Navigator agreement cannot be accepted right now.', null, 'omnivyra_admin');
  }
  if (agreementBlock) return { ...agreementBlock, detail: noticeLine ? [noticeLine] : [] };

  const acceptedLine = `Your company accepted version ${d.acceptedVersion ?? '?'}${d.acceptedAt ? ` on ${d.acceptedAt.slice(0, 10)}` : ''}.`;
  if (!setup || setup.acked !== true || !noticeFinal) {
    if (setup && setup.acked === null) return block('unknown', "We couldn't check the LinkedIn notice acknowledgement.", 'Reload the page to try again.', 'customer', null, [acceptedLine]);
    return block(noticeFinal ? 'action_needed' : 'unavailable', noticeLine ?? 'The LinkedIn notice has not been acknowledged.',
      noticeFinal ? 'Acknowledge the LinkedIn notice on this page when it is offered.' : null, noticeFinal ? 'customer' : 'omnivyra_admin', null, [acceptedLine]);
  }
  return pass('complete', [acceptedLine, noticeLine as string], 'customer');
}

function associationStep(i: OnboardingInput, account: SalesNavAccountReadinessSignal, provided: boolean): Draft {
  const a = account.association;
  if (provided) {
    switch (a.state) {
      case 'associated': return pass('complete', [`A Sales Navigator account is associated with you${a.accountLabel ? ` (${a.accountLabel})` : ''}.`], 'customer');
      case 'not_associated': return block('action_needed', 'No Sales Navigator account is associated with you yet.', 'Open Sales Navigator in Chrome and associate your account using the extension.', 'customer');
      case 'refused': return block('action_needed', FAILED_ASSOCIATION_TEXT[a.reason], 'Associate your own, current Sales Navigator account again.', 'customer');
      case 'unavailable_legal_stop': break;
      case 'not_yet_verifiable': return block('not_yet_verifiable', NOT_YET_VERIFIABLE_TEXT[a.reason], null, 'omnivyra_admin');
      default: return block('unknown', "We couldn't check your Sales Navigator account association.", 'Reload the page to try again.', 'customer');
    }
  }
  // default: the existing setup.bound read, under the legal switch
  if (i.setup.state === 'loading') return CHECKING('customer');
  if (i.setup.state !== 'ok') return block('unknown', "We couldn't check your Sales Navigator account association.", 'Reload the page to try again.', 'customer');
  const r = i.setup.setup.readiness;
  if (!r?.providerAuthorisation) return block('unknown', "We couldn't check your Sales Navigator account association.", 'Reload the page to try again.', 'customer');
  if (a.state === 'unavailable_legal_stop' || r.providerAuthorisation.extension !== true) {
    return block('unavailable', 'Associating a Sales Navigator account reads it from a LinkedIn page, so it stays off until LinkedIn permission and Omnivyra\'s legal clearance are in place. Nothing is read or linked.',
      null, 'external_provider', null, i.setup.setup.bound === true ? ['An account linked earlier is on record but is not used while this is off.'] : []);
  }
  const bound = i.setup.setup.bound;
  if (bound === true) return pass('complete', ['A LinkedIn account is linked for you through the extension.'], 'customer');
  if (bound === null) return block('unknown', "We couldn't check your Sales Navigator account association.", 'Reload the page to try again.', 'customer');
  return block('action_needed', 'No Sales Navigator account is associated with you yet.', 'Open Sales Navigator in Chrome and associate your account using the extension.', 'customer');
}

function subscriptionStep(account: SalesNavAccountReadinessSignal): Draft {
  const s = account.subscription;
  switch (s.state) {
    case 'verified': return pass('complete', [`Sales Navigator subscription verified${s.verifiedAt ? ` on ${s.verifiedAt.slice(0, 10)}` : ''}.`], 'customer');
    case 'not_eligible':
      if (s.reason === 'subscription_expired') {
        return block('action_needed', NOT_ELIGIBLE_TEXT[s.reason], 'Ask your Omnivyra Super Admin to renew your Sales Navigator seat record.', 'omnivyra_admin');
      }
      return block('action_needed', NOT_ELIGIBLE_TEXT[s.reason], s.reason === 'consent_withdrawn' ? 'A Company Admin must accept the agreement again.' : 'Use a LinkedIn account with an active Sales Navigator subscription.', 'customer');
    case 'not_yet_verifiable': {
      // integration 2026-12-04: every step that is not met says WHO acts and HOW
      if (s.reason === 'seat_not_recorded') {
        return block('not_yet_verifiable', NOT_YET_VERIFIABLE_TEXT[s.reason], 'Ask your Omnivyra Super Admin to record your Sales Navigator seat.', 'omnivyra_admin');
      }
      if (s.reason === 'no_account_associated') {
        return block('not_yet_verifiable', NOT_YET_VERIFIABLE_TEXT[s.reason], 'Associate your Sales Navigator account first (Sales Navigator account association); then ask your Omnivyra Super Admin to record its seat.', 'customer');
      }
      const actor: OnboardingActor = s.reason === 'signal_not_provided' ? 'omnivyra_admin' : 'external_provider';
      return block('not_yet_verifiable', NOT_YET_VERIFIABLE_TEXT[s.reason], null, actor);
    }
    default: return block('unknown', "We couldn't check the Sales Navigator subscription.", 'Reload the page to try again.', 'customer');
  }
}

function providerStep(i: OnboardingInput): Draft {
  if (i.setup.state === 'loading') return CHECKING('external_provider');
  const r = i.setup.state === 'ok' ? i.setup.setup.readiness : undefined;
  if (!r?.providerAuthorisation) return block('unknown', "We couldn't check provider authorisation.", 'Reload the page to try again.', 'external_provider');
  const routes = [r.providerAuthorisation.extension === true ? 'the Chrome extension' : null, r.providerAuthorisation.playwright === true ? "Omnivyra's managed browser" : null].filter(Boolean);
  if (routes.length) return pass('complete', [`Omnivyra has cleared Sales Navigator use through ${routes.join(' and ')}.`], 'external_provider');
  // integration 2026-12-04: the actor is Omnivyra (its owner and counsel run the review); never the customer
  return block('unavailable',
    "Omnivyra's legal and provider review is pending. LinkedIn's permission (or a LinkedIn-approved mechanism) for this use is not in place, and Omnivyra's legal clearance is not complete. Your company's acceptance of the agreement does not change this; it is a separate control.",
    "Nothing for you to do. Omnivyra's owner and counsel complete the review and switch this on per route once it is cleared.", 'omnivyra_admin');
}

function engineStep(i: OnboardingInput): Draft {
  if (i.setup.state === 'loading') return CHECKING('omnivyra_admin');
  const e = i.setup.state === 'ok' ? i.setup.setup.readiness?.engines : undefined;
  const ok = (x: unknown): x is { status: string; reasons: SalesNavReadinessReason[] } =>
    !!x && typeof x === 'object' && Array.isArray((x as { reasons?: unknown }).reasons);
  if (!e || !ok(e.chrome) || !ok(e.playwright)) return block('unknown', "We couldn't check the execution engines.", 'Reload the page to try again.', 'omnivyra_admin');
  const ENGINES = [['chrome', 'Chrome extension'], ['playwright', "Omnivyra's managed browser (Playwright)"]] as const;
  // integration 2026-12-04: each engine's own readiness, as its own line (never merged into one verdict)
  const perEngine = ENGINES.map(([k, n]) => (e[k].status === 'decided_at_submission'
    ? `${n}: no known blocker (checked again when you submit a list).`
    : `${n}: not available - ${e[k].reasons.map((r) => ENGINE_REASON_TEXT[r] ?? 'Not available right now.').join(' ') || 'Not available right now.'}`));
  const open = ENGINES.filter(([k]) => e[k].status === 'decided_at_submission');
  if (open.length) {
    return pass('no_blocker_known', [`No blocker is known for: ${open.map(([, n]) => n).join(', ')}. Omnivyra checks the engine again when you submit a list.`, ...perEngine], 'omnivyra_admin');
  }
  const reasons = Array.from(new Set([...e.chrome.reasons, ...e.playwright.reasons]));
  const first = reasons[0];
  return block('unavailable', reasons.map((r) => ENGINE_REASON_TEXT[r] ?? 'Not available right now.').join(' '),
    first === 'notice_not_accepted' ? 'A Company Admin accepts the Sales Navigator agreement in Sales Navigator settings.' : null, first ? REASON_ACTOR[first] ?? 'omnivyra_admin' : 'omnivyra_admin', null, perEngine);
}

const META: Record<OnboardingStepId, { title: string; purpose: string }> = {
  extension: { title: 'Connect the extension', purpose: 'The Omnivyra Sales Navigator extension, signed in to Omnivyra for this company, is how Omnivyra works in your browser.' },
  membership: { title: 'Company membership', purpose: 'Only active members of this company can set up and use Sales Navigator for it.' },
  agreement_presented: { title: 'Customer agreement presented', purpose: 'Your company must be able to read the exact Sales Navigator customer agreement, with its version and fingerprint.' },
  agreement_accepted: { title: 'Agreement accepted', purpose: 'A Company Admin accepts the agreement for your company; the acceptance is recorded permanently with its version and fingerprint.' },
  account_association: { title: 'Sales Navigator account association', purpose: 'Each person uses only their own, authorised Sales Navigator account.' },
  subscription_eligibility: { title: 'Subscription eligibility', purpose: 'Only an account with an active Sales Navigator subscription can be used. Free LinkedIn accounts cannot.' },
  provider_authorisation: { title: 'Provider authorisation', purpose: "LinkedIn's permission, or a LinkedIn-approved mechanism, is required before Omnivyra reads Sales Navigator pages. It is separate from your agreement." },
  execution_engine: { title: 'Execution engine', purpose: 'Omnivyra needs an eligible way to run the transfer: the Chrome extension or its managed browser.' },
  submission: { title: 'Saved-list submission', purpose: 'You can submit a saved Sales Navigator lead list once every step above is complete.' },
};
const ORDER: OnboardingStepId[] = ['extension', 'membership', 'agreement_presented', 'agreement_accepted', 'account_association',
  'subscription_eligibility', 'provider_authorisation', 'execution_engine', 'submission'];

export function buildOnboardingSteps(i: OnboardingInput): OnboardingStep[] {
  const provided = !!i.account;
  const account = i.account ?? ACCOUNT_SIGNAL_NOT_PROVIDED;
  // the server's Company Admin answer wins; the page role is used only when the server has none
  const adminView: boolean | null = i.governance.surface === 'enabled' && i.governance.isCompanyAdmin !== null
    ? i.governance.isCompanyAdmin
    : i.governance.surface === 'enabled' ? null : i.isCompanyAdmin;

  const presented = presentedStep(i);
  const drafts: Record<Exclude<OnboardingStepId, 'submission'>, Draft> = {
    extension: extensionStep(i),
    membership: membershipStep(i, adminView),
    agreement_presented: presented,
    agreement_accepted: acceptedStep(i, presented, adminView),
    account_association: associationStep(i, account, provided),
    subscription_eligibility: subscriptionStep(account),
    provider_authorisation: providerStep(i),
    execution_engine: engineStep(i),
  };
  // a non-member can never pass a later step
  if (i.setup.state === 'not_member') {
    for (const k of ['agreement_accepted', 'account_association', 'execution_engine'] as const) {
      if (PASSING_STATUSES.has(drafts[k].status)) drafts[k] = block('unavailable', 'You are not an active member of this company.', null, 'customer');
    }
  }

  const steps: OnboardingStep[] = ORDER.slice(0, 8).map((id, n) => ({
    id, number: n + 1, ...META[id], mandatory: true, ...drafts[id as Exclude<OnboardingStepId, 'submission'>],
  }));
  const open = steps.filter((s) => s.mandatory && !PASSING_STATUSES.has(s.status));
  const checking = open.some((s) => s.status === 'checking');
  const submission: Draft = open.length === 0
    ? pass('complete', ['Every prerequisite is met. Omnivyra checks them all again when you submit a list.'], 'customer')
    : checking
      ? block('checking', 'Still checking the prerequisites above.', null, open[0].actor)
      // follow-up 2026-12-06 (UAT-20): open prerequisites are NAMED, never numbered, in every user-visible text
      : block('unavailable', `Submission stays off until every prerequisite above is complete. Still open: ${open.map((s) => s.title).join(', ')}.`,
        open[0].nextAction ? `Next: ${open[0].title}.` : null, open[0].actor);
  steps.push({ id: 'submission', number: 9, ...META.submission, mandatory: true, ...submission });
  return steps;
}

/** For the extraction form (Agent B): true ONLY when the saved-list submission step (id 'submission') is complete. */
export function submissionEnabled(steps: readonly OnboardingStep[]): boolean {
  const s = steps.find((x) => x.id === 'submission');
  return !!s && s.status === 'complete' && steps.filter((x) => x.mandatory && x.id !== 'submission').every((x) => PASSING_STATUSES.has(x.status));
}
