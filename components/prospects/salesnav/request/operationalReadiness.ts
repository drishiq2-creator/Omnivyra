/**
 * Sales Navigator OPERATIONAL readiness (UAT-20 / UAT-23 / UAT-24, 2026-12-06): the words the lead-acquisition page
 * (/prospects/salesnav) shows for every open prerequisite. Pure, read-only over THE one state machine
 * (onboarding/onboardingSteps.ts buildOnboardingSteps + submissionEnabled) - it decides nothing on its own.
 *
 * The page never shows a step NUMBER (UAT-20): each open prerequisite is named by its title, with its reason, who is
 * responsible, the next action, whether the dependency is internal or external, and a direct link to the matching
 * section of the settings page (/settings/integrations/sales-navigator#<section>). The aggregate "submission" step is
 * not shown at all (its sentence is a list of step numbers); its open/closed answer is used via submissionEnabled.
 */
import { STATUS_LABEL, submissionEnabled } from '../onboarding/onboardingSteps';
import { type OnboardingStep, type OnboardingStepId, PASSING_STATUSES } from '../onboarding/readinessTypes';

export const SALESNAV_SETTINGS_PATH = '/settings/integrations/sales-navigator';

/**
 * The settings page's section anchors - Agent A's ids on /settings/integrations/sales-navigator (coordinator,
 * 2026-12-06). #sn-outstanding (the settings page's own outstanding list) is not a per-step target.
 */
export type SettingsSection = 'sn-company' | 'sn-customer-agreement' | 'sn-browser-extension' | 'sn-accounts' | 'sn-provider';

export const STEP_SECTION: Readonly<Record<Exclude<OnboardingStepId, 'submission'>, SettingsSection>> = Object.freeze({
  membership: 'sn-company',
  agreement_presented: 'sn-customer-agreement',
  agreement_accepted: 'sn-customer-agreement',
  extension: 'sn-browser-extension',
  account_association: 'sn-accounts',
  subscription_eligibility: 'sn-accounts',
  provider_authorisation: 'sn-provider',
  execution_engine: 'sn-provider',
});

export const settingsHref = (section: SettingsSection): string => `${SALESNAV_SETTINGS_PATH}#${section}`;

export type ResponsibleParty = 'you' | 'company_admin' | 'omnivyra' | 'linkedin_legal';
export const RESPONSIBLE_LABEL: Readonly<Record<ResponsibleParty, string>> = Object.freeze({
  you: 'You',
  company_admin: 'Your Company Admin',
  omnivyra: 'Omnivyra',
  linkedin_legal: 'LinkedIn / legal review',
});

export type Dependency = 'internal' | 'external';
export const DEPENDENCY_LABEL: Readonly<Record<Dependency, string>> = Object.freeze({
  internal: 'Internal (your company or Omnivyra)',
  external: 'External (LinkedIn / legal)',
});

export interface PrerequisiteLine {
  readonly id: Exclude<OnboardingStepId, 'submission'>;
  /** The prerequisite by NAME (the step's title), never its number. */
  readonly name: string;
  readonly reason: string;
  readonly responsible: ResponsibleParty;
  readonly nextAction: string;
  readonly dependency: Dependency;
  readonly section: SettingsSection;
  readonly href: string;
}

/** Steps whose customer-side action belongs to the company's admin, not the signed-in user. */
const ADMIN_STEPS: ReadonlySet<OnboardingStepId> = new Set<OnboardingStepId>(['membership', 'agreement_presented', 'agreement_accepted']);

function responsibleFor(s: OnboardingStep): ResponsibleParty {
  if (s.actor === 'external_provider') return 'linkedin_legal';
  if (s.actor === 'omnivyra_admin') return 'omnivyra';
  if (s.actor === 'company_admin') return 'company_admin';
  return ADMIN_STEPS.has(s.id) ? 'company_admin' : 'you';
}

/**
 * Follow-up 2026-12-06: onboardingSteps.ts now names its cross-references itself, so this is a harmless GUARD (a
 * no-op today) against a numbered text coming back.
 * A step's own text may point at another step by number ("(step 3)"). The operational page names it instead, from
 * the steps' own number -> title mapping (structured, not a guess). The aggregate submission sentence is never used.
 */
export function nameStepReferences(text: string, steps: readonly OnboardingStep[]): string {
  const title = (n: string): string | null => steps.find((s) => s.number === Number(n) && s.id !== 'submission')?.title ?? null;
  return text
    .replace(/\(step (\d+)\)/gi, (m, n: string) => { const t = title(n); return t ? `("${t}")` : '(see Sales Navigator settings)'; })
    .replace(/\bstep (\d+)\b/gi, (m, n: string) => { const t = title(n); return t ? `"${t}"` : 'the related prerequisite'; });
}

/** Every mandatory prerequisite that does not pass, in the state machine's order, as a named line. */
export function operationalPrerequisites(steps: readonly OnboardingStep[]): PrerequisiteLine[] {
  return steps
    .filter((s): s is OnboardingStep & { id: Exclude<OnboardingStepId, 'submission'> } => s.id !== 'submission' && s.mandatory && !PASSING_STATUSES.has(s.status))
    .map((s) => {
      const responsible = responsibleFor(s);
      const section = STEP_SECTION[s.id];
      const reason = s.whyUnavailable ?? (s.status === 'checking' ? 'Still being checked.' : STATUS_LABEL[s.status]);
      const nextAction = s.nextAction
        ?? (responsible === 'you' ? 'Open Sales Navigator settings to complete it.'
          : `No action is needed from you: ${RESPONSIBLE_LABEL[responsible]} must act.`);
      return {
        id: s.id,
        name: s.title,
        reason: nameStepReferences(reason, steps),
        responsible,
        nextAction: nameStepReferences(nextAction, steps),
        dependency: s.actor === 'external_provider' || s.id === 'provider_authorisation' ? 'external' : 'internal',
        section,
        href: settingsHref(section),
      };
    });
}

export type OperationalReadiness =
  | { readonly state: 'checking'; readonly open: PrerequisiteLine[] }
  | { readonly state: 'ready'; readonly open: [] }
  | { readonly state: 'not_ready'; readonly open: PrerequisiteLine[] };

/**
 * The page's one-line verdict: ready ONLY when the state machine's submissionEnabled says so. 'checking' only while
 * EVERY open prerequisite is still being checked; one known open prerequisite already makes it 'not_ready' (the
 * still-checking ones are listed as "Still being checked").
 */
export function operationalReadiness(steps: readonly OnboardingStep[]): OperationalReadiness {
  if (submissionEnabled(steps)) return { state: 'ready', open: [] };
  const open = operationalPrerequisites(steps);
  const checking = (l: PrerequisiteLine) => steps.find((s) => s.id === l.id)?.status === 'checking';
  if (open.length === 0 || open.every(checking)) return { state: 'checking', open };
  return { state: 'not_ready', open };
}
