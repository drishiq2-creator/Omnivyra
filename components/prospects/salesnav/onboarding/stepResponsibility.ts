/**
 * UAT-18 (owner 2026-12-06): every OPEN onboarding step says who is responsible, whether that is inside or outside the
 * customer's company, and a next action - also when the step itself has nothing for the customer to do.
 *
 * PURE and display-only: it reads a step the state machine (onboardingSteps.ts) already built and never changes its
 * status. The four responsible parties the owner named:
 *   - customer        you, the signed-in user;
 *   - company_admin   a Company Admin of your company (agreement acceptance, membership);
 *   - omnivyra        Omnivyra (switches, seat records, agreement publication);
 *   - provider_legal  LinkedIn's permission and Omnivyra's legal clearance (the legal/provider stop).
 */
import type { OnboardingStep } from './readinessTypes';
import { PASSING_STATUSES } from './readinessTypes';

export type ResponsibleParty = 'customer' | 'company_admin' | 'omnivyra' | 'provider_legal';

export interface StepResponsibility {
  readonly party: ResponsibleParty;
  readonly label: string;
  readonly scope: 'Inside your company' | 'Outside your company';
  /** Always set for an open step. */
  readonly next: string;
}

const LABEL: Record<ResponsibleParty, string> = {
  customer: 'You',
  company_admin: 'Your Company Admin',
  omnivyra: 'Omnivyra',
  provider_legal: 'LinkedIn / legal clearance (Omnivyra legal and LinkedIn)',
};

function partyOf(step: OnboardingStep): ResponsibleParty {
  if (step.actor === 'external_provider') return 'provider_legal';
  // the provider step is the legal/provider stop whatever actor the builder names (it names Omnivyra's owner/counsel)
  if (step.id === 'provider_authorisation' && step.status !== 'unknown' && step.status !== 'checking') return 'provider_legal';
  if (step.actor === 'omnivyra_admin') return 'omnivyra';
  if (step.actor === 'company_admin') return 'company_admin';
  const kind = step.action?.kind;
  if (kind === 'request_admin_acceptance' || (step.id === 'agreement_accepted' && kind === 'review_agreement')) return 'company_admin';
  if (step.id === 'membership' && step.status === 'action_needed') return 'company_admin';
  return 'customer';
}

function fallbackNext(party: ResponsibleParty): string {
  if (party === 'provider_legal') return 'Nothing for your company to do. Omnivyra completes its legal review and LinkedIn\'s permission; this page updates when that changes.';
  if (party === 'omnivyra') return 'Nothing for your company to do. Omnivyra acts; this page updates when that changes.';
  if (party === 'company_admin') return 'Ask a Company Admin of your company to act.';
  return 'Press Check again after you have acted.';
}

export function stepResponsibility(step: OnboardingStep, viewerIsCompanyAdmin = false): StepResponsibility {
  const party = partyOf(step);
  const label = party === 'company_admin' && viewerIsCompanyAdmin ? 'You (as Company Admin)' : LABEL[party];
  return {
    party,
    label,
    scope: party === 'customer' || party === 'company_admin' ? 'Inside your company' : 'Outside your company',
    next: step.nextAction ?? fallbackNext(party),
  };
}

/** The open (not passing) steps, in order, without the submission step. */
export function openPrerequisites(steps: readonly OnboardingStep[]): OnboardingStep[] {
  return steps.filter((s) => s.id !== 'submission' && s.mandatory && !PASSING_STATUSES.has(s.status));
}

/**
 * Follow-up 2026-12-06 (owner: "a usable product, not a readiness dashboard"): an open step whose ONLY blocker is
 * outside the customer's company - Omnivyra's legal/provider clearance or an Omnivyra publication/switch - with nothing
 * for the customer or a Company Admin to do. The overview lists these together in ONE card (named, never hidden; the
 * step's status is unchanged). A step with a button, an "ask someone" next action, or a "couldn't check" is NOT one.
 */
export function waitsOnClearance(step: OnboardingStep): boolean {
  if (step.id === 'submission' || !step.mandatory) return false;
  if (step.status !== 'unavailable' && step.status !== 'not_yet_verifiable') return false;
  if (step.action !== null) return false;
  const party = partyOf(step);
  if (party !== 'provider_legal' && party !== 'omnivyra') return false;
  return step.nextAction === null || /^Nothing for you/.test(step.nextAction);
}
