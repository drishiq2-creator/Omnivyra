/**
 * Sales Navigator ONBOARDING CHECKLIST (round 32 A1): the nine prerequisites, each with its status (from server state
 * or the extension's own report - never assumed), its purpose, the next action, a button where the customer can act,
 * an honest "why unavailable", and who acts (your company, Omnivyra, or LinkedIn).
 *
 * Reads only existing routes (onboardingClient.ts). The agreement step opens the TPIG agreement panel; the extension
 * step defers sign-in to the readiness panel's pairing control (Agent E owns pairing) via onPairRequested, or scrolls
 * to it. Submission (step 9) is reported to the page through onSubmissionChange; this component opens nothing.
 *
 * UAT-15/-16/-17/-18 (owner 2026-12-06), layout 'overview' (the integration settings page): the checklist reads the
 * page's SHARED extension-auth and agreement state (no second probe, no second governance read), and its extension and
 * agreement steps LINK in-page to the one section that owns that control - it renders no second sign-in, accept or
 * history control. Open steps come first, by NAME (not number). In every layout each open step shows its reason, the
 * responsible party, inside/outside your company, and a next action (stepResponsibility.ts).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestProductExtensionStatus, type ProductExtensionStatus } from '@/hooks/useExtensionBridge';
import { loadSetupState } from './onboardingClient';
import { buildOnboardingSteps, type SetupState, STATUS_LABEL, submissionEnabled } from './onboardingSteps';
import { type OnboardingStep, type OnboardingStepStatus, PASSING_STATUSES, type SalesNavAccountReadinessSignal } from './readinessTypes';
import { SalesNavAgreementHistory, SalesNavAgreementPanel } from './SalesNavAgreementPanel';
import SalesNavTeamSeatsPanel from './SalesNavTeamSeatsPanel';
import { reReadAcceptance, requestAdminAcceptanceNotice, type SalesNavGovernance, useSalesNavGovernance } from './useSalesNavGovernance';
import { openPrerequisites, stepResponsibility, waitsOnClearance } from './stepResponsibility';
import type { SalesNavExtensionAuth } from '../useSalesNavExtensionAuth';

const STATUS_CLASS: Record<OnboardingStepStatus, string> = {
  checking: 'bg-gray-50 text-gray-600 border-gray-200',
  complete: 'bg-green-50 text-green-800 border-green-200',
  reported: 'bg-green-50 text-green-800 border-green-200',
  no_blocker_known: 'bg-blue-50 text-blue-800 border-blue-200',
  action_needed: 'bg-amber-50 text-amber-800 border-amber-200',
  waiting: 'bg-gray-100 text-gray-700 border-gray-200',
  unavailable: 'bg-gray-100 text-gray-700 border-gray-200',
  not_yet_verifiable: 'bg-gray-100 text-gray-700 border-gray-200',
  unknown: 'bg-amber-50 text-amber-800 border-amber-200',
};

export interface SalesNavOnboardingChecklistProps {
  companyId: string;
  /** The page's display-only role (canSeeRevokeAdminControls). The server's answer wins when it has one. */
  isCompanyAdmin?: boolean;
  /** CT gap E-2: the signed-in Omnivyra user's id (an extension session of ANOTHER user of this company does not pass step 1). */
  currentUserId?: string | null;
  /** Agent B's account association + subscription signal (readinessTypes.ts). Absent = "Not yet verifiable". */
  accountSignal?: SalesNavAccountReadinessSignal;
  /** Called when the customer presses the extension sign-in action (the page routes it to the pairing control). */
  onPairRequested?: () => void;
  /** Step 9 state for the extraction form (true ONLY when every mandatory step passes). */
  onSubmissionChange?: (enabled: boolean) => void;
  /**
   * Integration 2026-12-04: the page's own GET /api/salesnav/setup answer. When given, the checklist uses it instead of
   * reading /setup a second time (same route, same tenant guard); 'Check again' then asks the page to re-read it.
   */
  setupState?: SetupState;
  onRefreshSetup?: () => Promise<void> | void;
  /** UAT-16: the page's ONE extension-auth state (useSalesNavExtensionAuth). Given: the checklist never probes itself. */
  extensionAuth?: SalesNavExtensionAuth;
  /** UAT-16: the page's ONE agreement state (useSalesNavGovernance). Given: the checklist never reads it on mount. */
  governance?: SalesNavGovernance;
  /**
   * 'standalone' (default): the checklist as before (its own agreement panel, history and team seats).
   * 'overview' (UAT-15/-17): open steps first, by name; the extension and agreement steps are in-page LINKS to the
   * sections given in `links` (the one sign-in / accept / history control lives there).
   */
  layout?: 'standalone' | 'overview';
  links?: { extension: string; agreement: string };
  /** Tests only. */
  probe?: (product: 'salesnav') => Promise<ProductExtensionStatus>;
}

export default function SalesNavOnboardingChecklist({
  companyId, isCompanyAdmin = false, currentUserId = null, accountSignal, onPairRequested, onSubmissionChange, probe = requestProductExtensionStatus,
  setupState, onRefreshSetup, extensionAuth, governance, layout = 'standalone', links,
}: SalesNavOnboardingChecklistProps) {
  const [ownExt, setExt] = useState<ProductExtensionStatus | null>(null);
  const ext = extensionAuth ? extensionAuth.status : ownExt;
  const [ownSetup, setSetup] = useState<SetupState>({ state: 'loading' });
  const setup = setupState ?? ownSetup;
  const pageOwnsSetup = setupState !== undefined;
  // N4 (useSalesNavGovernance): `lastEnabled` is the last governance view that ANSWERED; steps use the live read
  const ownGov = useSalesNavGovernance(companyId, { autoLoad: false });
  const govApi = governance ?? ownGov;
  const { gov, lastEnabled, history } = govApi;
  const reloadGov = govApi.reload;
  const govShared = governance !== undefined;
  const overview = layout === 'overview' && !!links;
  const [panelOpen, setPanelOpen] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const refreshPageSetup = useRef(onRefreshSetup);
  refreshPageSetup.current = onRefreshSetup;
  // refreshPage: only an explicit "Check again" asks the page to re-read /setup (the page already read it on mount).
  // A shared governance state is read by its owner on mount; the checklist re-reads it on "Check again" only.
  const loadServer = useCallback(async (refreshPage = false): Promise<void> => {
    const [s] = await Promise.all([
      pageOwnsSetup ? Promise.resolve(null) : loadSetupState(companyId),
      govShared && !refreshPage ? Promise.resolve() : reloadGov(),
      pageOwnsSetup && refreshPage && refreshPageSetup.current ? refreshPageSetup.current() : Promise.resolve(),
    ]);
    if (s) setSetup(s);
  }, [companyId, pageOwnsSetup, govShared, reloadGov]);
  // after an acceptance / withdrawal: the agreement state (and this checklist's own /setup read, as before)
  const reloadAfterWrite = useCallback(async () => {
    const [g, s] = await Promise.all([reloadGov(), pageOwnsSetup ? Promise.resolve(null) : loadSetupState(companyId)]);
    if (s) setSetup(s);
    return g;
  }, [companyId, pageOwnsSetup, reloadGov]);
  const sharedAuth = useRef(extensionAuth);
  sharedAuth.current = extensionAuth;
  const extShared = extensionAuth !== undefined;
  const checkExtension = useCallback(async (explicit = false) => {
    // UAT-16: a shared state is probed by its owner on mount; "Check again" re-reads it in the background
    if (extShared) { if (explicit) await sharedAuth.current?.refresh({ background: true }); return; }
    setExt(null);
    try { setExt(await probe('salesnav')); } catch { setExt({ detected: false }); }
  }, [probe, extShared]);
  const refreshAll = useCallback(async (refreshPage = false) => { await Promise.all([checkExtension(refreshPage), loadServer(refreshPage)]); }, [checkExtension, loadServer]);
  useEffect(() => { void refreshAll(); }, [refreshAll]);

  const steps = useMemo(() => buildOnboardingSteps({
    companyId, extension: ext, setup, governance: gov.state, account: accountSignal, isCompanyAdmin, currentUserId,
  }), [companyId, ext, setup, gov.state, accountSignal, isCompanyAdmin, currentUserId]);
  const enabled = submissionEnabled(steps);
  useEffect(() => { onSubmissionChange?.(enabled); }, [enabled, onSubmissionChange]);

  const g = gov.state.surface === 'enabled' ? gov.state : null;
  const serverAdmin = g?.isCompanyAdmin === true;
  // UAT-18: whether "Company Admin" means the viewer (the server's answer wins; the page role only when it has none)
  const viewerIsAdmin = g ? g.isCompanyAdmin === true || (g.isCompanyAdmin === null && isCompanyAdmin) : isCompanyAdmin;
  const agreement = g?.agreement ?? null;
  const shown = g ?? (lastEnabled?.state.surface === 'enabled' ? lastEnabled.state : null);
  const shownAgreement = agreement ?? shown?.agreement ?? null;

  async function act(step: OnboardingStep) {
    const kind = step.action?.kind;
    setNotice(null);
    if (kind === 'check_again') { await refreshAll(true); return; }
    if (kind === 'pair_extension') {
      if (onPairRequested) { onPairRequested(); return; }
      try { document.querySelector('[data-testid="readiness-pairing"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* best effort */ }
      return;
    }
    if (kind === 'review_agreement') { setPanelOpen(true); return; }
    if (kind === 'request_admin_acceptance') setNotice(await requestAdminAcceptanceNotice(companyId));
  }

  // UAT-15/-17 (overview): the extension and agreement actions are in-page links to the ONE section that owns them
  const linkFor = (s: OnboardingStep): { href: string; label: string } | null => {
    if (!overview || !links || !s.action) return null;
    if (s.action.kind === 'pair_extension') return { href: links.extension, label: 'Go to Browser extension' };
    if (s.action.kind === 'review_agreement' || s.action.kind === 'request_admin_acceptance') return { href: links.agreement, label: 'Go to Customer agreement' };
    return null;
  };
  const openSteps = openPrerequisites(steps);
  // UAT-18 (overview): the submission step NAMES what is still open, never step numbers
  const submissionWhy = (s: OnboardingStep): string | null => (overview && s.id === 'submission' && openSteps.length
    ? `Submission stays off until every prerequisite is complete. Still open: ${openSteps.map((o) => o.title).join(', ')}.` : s.whyUnavailable);
  const submissionNext = (s: OnboardingStep): string | null => (overview && s.id === 'submission' && openSteps.length
    ? `Next: ${openSteps[0].title}.` : s.nextAction);
  const responsibilityOf = (s: OnboardingStep) => {
    const r = stepResponsibility(s.id === 'submission' && openSteps.length ? openSteps[0] : s, viewerIsAdmin);
    return { ...r, next: submissionNext(s) ?? r.next };
  };
  // follow-up 2026-12-06 (overview): actionable steps first, as their own cards; the steps whose ONLY blocker is outside
  // the company in ONE card (named, never hidden, status unchanged); the submission step; completed steps collapsed.
  const grouped = overview ? steps.filter(waitsOnClearance) : [];
  const groupedIds = new Set(grouped.map((s) => s.id));
  const passing = (s: OnboardingStep) => PASSING_STATUSES.has(s.status);
  const firstSteps = overview ? steps.filter((s) => !passing(s) && !groupedIds.has(s.id) && s.id !== 'submission') : steps;
  const submissionStep = overview ? steps.filter((s) => s.id === 'submission' && !passing(s)) : [];
  const completed = overview ? steps.filter(passing) : [];
  const legalGroup = grouped.some((s) => stepResponsibility(s).party === 'provider_legal');

  const renderStep = (s: OnboardingStep) => {
    const open = !PASSING_STATUSES.has(s.status) && s.status !== 'checking';
    const r = responsibilityOf(s);
    const link = linkFor(s);
    const why = submissionWhy(s);
    return (
      <li key={s.id} data-testid={`onboarding-step-${s.id}`} data-status={s.status}
        className="flex flex-col gap-1 border-t border-gray-100 py-3 first:border-t-0 sm:flex-row sm:items-start sm:gap-4">
        <div className="w-60 shrink-0">
          <p className="text-sm font-medium text-gray-900" data-testid={`onboarding-step-${s.id}-title`}>{overview ? s.title : `${s.number}. ${s.title}`}</p>
          <p className="text-xs text-gray-500">Who acts: <span data-testid={`onboarding-step-${s.id}-actor`}>{r.label}</span></p>
          {open && <p className="text-xs text-gray-500" data-testid={`onboarding-step-${s.id}-scope`}>{r.scope}</p>}
        </div>
        <div className="flex-1 space-y-1 text-sm text-gray-700">
          <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[s.status]}`} data-testid={`onboarding-step-${s.id}-status`}>{STATUS_LABEL[s.status]}</span>
          {!(overview && passing(s)) && <p className="text-xs text-gray-500">{s.purpose}</p>}
          {s.detail.map((d) => <p key={d}>{d}</p>)}
          {why && <p data-testid={`onboarding-step-${s.id}-why`}>{why}</p>}
          {open
            ? <p className="font-medium" data-testid={`onboarding-step-${s.id}-next`}>Next: {r.next.replace(/^Next: /, '')}</p>
            : s.nextAction && <p className="font-medium" data-testid={`onboarding-step-${s.id}-next`}>Next: {s.nextAction}</p>}
          {link ? (
            <a href={link.href} data-testid={`onboarding-step-${s.id}-link`} className="mt-1 inline-block text-sm font-medium text-purple-700 hover:underline">{link.label}</a>
          ) : s.action && (
            <button type="button" onClick={() => { void act(s); }} data-testid={`onboarding-step-${s.id}-action`}
              className="mt-1 rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">{s.action.label}</button>
          )}
        </div>
      </li>
    );
  };
  /** A grouped step: its name and status on one line; its own reason behind "Why" (the group says the shared one once). */
  const renderGroupedStep = (s: OnboardingStep) => (
    <li key={s.id} data-testid={`onboarding-step-${s.id}`} data-status={s.status} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1 text-sm">
      <span className="font-medium text-gray-900" data-testid={`onboarding-step-${s.id}-title`}>{s.title}</span>
      <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[s.status]}`} data-testid={`onboarding-step-${s.id}-status`}>{STATUS_LABEL[s.status]}</span>
      {s.whyUnavailable && (
        <details className="w-full text-xs text-gray-600">
          <summary className="cursor-pointer text-gray-500">Why</summary>
          <p data-testid={`onboarding-step-${s.id}-why`}>{s.whyUnavailable}</p>
          {s.detail.map((d) => <p key={d}>{d}</p>)}
        </details>
      )}
    </li>
  );

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="sn-onboarding">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-gray-900">{overview ? 'Outstanding prerequisites' : 'Set up Sales Navigator'}</h2>
          <p className="mt-1 text-sm text-gray-600">
            {overview
              ? 'What still has to happen before your company can submit a saved lead list. What you can do comes first.'
              : 'Every step below must be complete before you can submit a saved lead list. Each step says who needs to act.'}
          </p>
        </div>
        <button type="button" onClick={() => { void refreshAll(true); }} data-testid="sn-onboarding-check-again"
          className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Check again</button>
      </div>

      {notice && <p role={notice.ok ? 'status' : 'alert'} data-testid="sn-onboarding-notice" className={`mt-3 text-sm ${notice.ok ? 'text-gray-700' : 'text-red-700'}`}>{notice.text}</p>}

      <ol className="mt-4">{firstSteps.map(renderStep)}</ol>

      {grouped.length > 0 && (
        <div className="mt-4 rounded-xl border border-gray-200 bg-gray-50 p-4" data-testid="sn-outstanding-legal-group">
          <h3 className="text-sm font-semibold text-gray-900">
            {legalGroup ? 'Waiting on legal clearance and LinkedIn permission' : 'Waiting on Omnivyra'}
          </h3>
          <p className="mt-1 text-sm text-gray-700">
            {legalGroup
              ? "These steps cannot move until Omnivyra completes its legal review and LinkedIn's permission (or a LinkedIn-approved mechanism) is in place. Your company's own setup does not change this."
              : 'These steps cannot move until Omnivyra acts. Your company\'s own setup does not change this.'}
          </p>
          <p className="mt-1 text-xs text-gray-500">
            Who acts: <span data-testid="sn-outstanding-legal-group-actor">{legalGroup ? 'LinkedIn / legal clearance (Omnivyra legal and LinkedIn)' : 'Omnivyra'}</span>
            {' · '}<span data-testid="sn-outstanding-legal-group-scope">Outside your company</span>
          </p>
          <p className="mt-1 text-sm font-medium" data-testid="sn-outstanding-legal-group-next">Next: Nothing for your company to do. This page updates when it changes.</p>
          <ul className="mt-2 border-t border-gray-200 pt-2">{grouped.map(renderGroupedStep)}</ul>
        </div>
      )}

      {submissionStep.length > 0 && <ol className="mt-4">{submissionStep.map(renderStep)}</ol>}

      {completed.length > 0 && (
        <details className="mt-4" data-testid="sn-outstanding-completed">
          <summary className="cursor-pointer text-sm font-medium text-gray-700">Completed ({completed.length})</summary>
          <ol className="mt-2">{completed.map(renderStep)}</ol>
        </details>
      )}

      {!overview && panelOpen && shownAgreement && (
        <div className="mt-4">
          <SalesNavAgreementPanel
            companyId={companyId}
            agreement={shownAgreement}
            authorityDeclaration={gov.authorityDeclaration ?? lastEnabled?.authorityDeclaration ?? null}
            canAccept={shown?.isCompanyAdmin === true}
            alreadyAccepted={g?.decision?.allowed === true && g?.decision?.acceptedVersion === shownAgreement.version}
            withdrawnConsentId={shown?.decision?.state === 'withdrawn' ? shown.decision.consentRecordId : null}
            reRead={async () => {
              // F7(c) / N4: accepted is shown ONLY from a re-read decision that answered, for THIS version
              const out = await reReadAcceptance(reloadAfterWrite, shownAgreement.version);
              if (out === 'accepted') { setPanelOpen(false); setNotice({ ok: true, text: 'The acceptance was recorded for your company.' }); }
              return out;
            }}
            onClose={() => setPanelOpen(false)}
          />
        </div>
      )}
      {!overview && g && (
        <SalesNavAgreementHistory companyId={companyId} history={history}
          canWithdraw={serverAdmin && history?.state === 'ok' && history.audience === 'company_admin'} onChanged={async () => { await reloadAfterWrite(); }} />
      )}
      {/* 060 (owner D-3 changed): Team seats - the SERVER-confirmed Company Admin attests its team's seats. On the
          settings page (overview) seats belong to the Accounts, seats & allowance section. */}
      {!overview && (<>{serverAdmin && <SalesNavTeamSeatsPanel companyId={companyId} />}</>)}
    </section>
  );
}
