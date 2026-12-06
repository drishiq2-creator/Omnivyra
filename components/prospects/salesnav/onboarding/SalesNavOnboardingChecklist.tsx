/**
 * Sales Navigator ONBOARDING CHECKLIST (round 32 A1): the nine prerequisites, each with its status (from server state
 * or the extension's own report - never assumed), its purpose, the next action, a button where the customer can act,
 * an honest "why unavailable", and who acts (your company, Omnivyra, or LinkedIn).
 *
 * Reads only existing routes (onboardingClient.ts). The agreement step opens the TPIG agreement panel; the extension
 * step defers sign-in to the readiness panel's pairing control (Agent E owns pairing) via onPairRequested, or scrolls
 * to it. Submission (step 9) is reported to the page through onSubmissionChange; this component opens nothing.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestProductExtensionStatus, type ProductExtensionStatus } from '@/hooks/useExtensionBridge';
import {
  type GovernanceLoad, type HistoryLoad, loadGovernance, loadSalesNavHistory, loadSetupState, refusalText,
  requestSalesNavAcceptance,
} from './onboardingClient';
import { buildOnboardingSteps, type SetupState, STATUS_LABEL, submissionEnabled } from './onboardingSteps';
import { ACTOR_LABEL, type OnboardingStep, type OnboardingStepStatus, type SalesNavAccountReadinessSignal } from './readinessTypes';
import { SalesNavAgreementHistory, SalesNavAgreementPanel } from './SalesNavAgreementPanel';
import SalesNavTeamSeatsPanel from './SalesNavTeamSeatsPanel';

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
  /** Tests only. */
  probe?: (product: 'salesnav') => Promise<ProductExtensionStatus>;
}

export default function SalesNavOnboardingChecklist({
  companyId, isCompanyAdmin = false, currentUserId = null, accountSignal, onPairRequested, onSubmissionChange, probe = requestProductExtensionStatus,
  setupState, onRefreshSetup,
}: SalesNavOnboardingChecklistProps) {
  const [ext, setExt] = useState<ProductExtensionStatus | null>(null);
  const [ownSetup, setSetup] = useState<SetupState>({ state: 'loading' });
  const setup = setupState ?? ownSetup;
  const pageOwnsSetup = setupState !== undefined;
  const [gov, setGov] = useState<GovernanceLoad>({ state: { surface: 'loading' }, authorityDeclaration: null });
  // N4: the last governance view that ANSWERED. An open agreement form keeps it while a re-read fails, so the admin can
  // retry with the SAME attempt (same slot, same key) instead of the form disappearing. Steps always use the live read.
  const [lastEnabled, setLastEnabled] = useState<GovernanceLoad | null>(null);
  const [history, setHistory] = useState<HistoryLoad | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const refreshPageSetup = useRef(onRefreshSetup);
  refreshPageSetup.current = onRefreshSetup;
  // refreshPage: only an explicit "Check again" asks the page to re-read /setup (the page already read it on mount)
  const loadServer = useCallback(async (refreshPage = false): Promise<GovernanceLoad> => {
    const [s, g] = await Promise.all([
      pageOwnsSetup ? Promise.resolve(null) : loadSetupState(companyId),
      loadGovernance(companyId),
      pageOwnsSetup && refreshPage && refreshPageSetup.current ? refreshPageSetup.current() : Promise.resolve(),
    ]);
    if (s) setSetup(s);
    setGov(g);
    if (g.state.surface === 'enabled' && g.state.readable) setLastEnabled(g);
    setHistory(g.state.surface === 'enabled' ? await loadSalesNavHistory(companyId) : null);
    return g;
  }, [companyId, pageOwnsSetup]);
  const checkExtension = useCallback(async () => {
    setExt(null);
    try { setExt(await probe('salesnav')); } catch { setExt({ detected: false }); }
  }, [probe]);
  const refreshAll = useCallback(async (refreshPage = false) => { await Promise.all([checkExtension(), loadServer(refreshPage)]); }, [checkExtension, loadServer]);
  useEffect(() => { void refreshAll(); }, [refreshAll]);

  const steps = useMemo(() => buildOnboardingSteps({
    companyId, extension: ext, setup, governance: gov.state, account: accountSignal, isCompanyAdmin, currentUserId,
  }), [companyId, ext, setup, gov.state, accountSignal, isCompanyAdmin, currentUserId]);
  const enabled = submissionEnabled(steps);
  useEffect(() => { onSubmissionChange?.(enabled); }, [enabled, onSubmissionChange]);

  const g = gov.state.surface === 'enabled' ? gov.state : null;
  const serverAdmin = g?.isCompanyAdmin === true;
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
    if (kind === 'request_admin_acceptance') {
      const out = await requestSalesNavAcceptance(companyId);
      setNotice(out.outcome === 'done'
        ? { ok: true, text: 'Your Company Admins were asked to review the Sales Navigator agreement.' }
        : out.outcome === 'unknown'
          ? { ok: false, text: "We couldn't confirm the request was sent. Please try again." }
          : { ok: false, text: refusalText(out.code) });
    }
  }

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="sn-onboarding">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Set up Sales Navigator</h2>
          <p className="mt-1 text-sm text-gray-600">Every step below must be complete before you can submit a saved lead list. Each step says who needs to act.</p>
        </div>
        <button type="button" onClick={() => { void refreshAll(true); }} data-testid="sn-onboarding-check-again"
          className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Check again</button>
      </div>

      {notice && <p role={notice.ok ? 'status' : 'alert'} data-testid="sn-onboarding-notice" className={`mt-3 text-sm ${notice.ok ? 'text-gray-700' : 'text-red-700'}`}>{notice.text}</p>}

      <ol className="mt-4">
        {steps.map((s) => (
          <li key={s.id} data-testid={`onboarding-step-${s.id}`} data-status={s.status}
            className="flex flex-col gap-1 border-t border-gray-100 py-3 first:border-t-0 sm:flex-row sm:items-start sm:gap-4">
            <div className="w-60 shrink-0">
              <p className="text-sm font-medium text-gray-900">{s.number}. {s.title}</p>
              <p className="text-xs text-gray-500">Who acts: <span data-testid={`onboarding-step-${s.id}-actor`}>{ACTOR_LABEL[s.actor]}</span></p>
            </div>
            <div className="flex-1 space-y-1 text-sm text-gray-700">
              <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[s.status]}`} data-testid={`onboarding-step-${s.id}-status`}>{STATUS_LABEL[s.status]}</span>
              <p className="text-xs text-gray-500">{s.purpose}</p>
              {s.detail.map((d) => <p key={d}>{d}</p>)}
              {s.whyUnavailable && <p data-testid={`onboarding-step-${s.id}-why`}>{s.whyUnavailable}</p>}
              {s.nextAction && <p className="font-medium" data-testid={`onboarding-step-${s.id}-next`}>Next: {s.nextAction}</p>}
              {s.action && (
                <button type="button" onClick={() => { void act(s); }} data-testid={`onboarding-step-${s.id}-action`}
                  className="mt-1 rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">{s.action.label}</button>
              )}
            </div>
          </li>
        ))}
      </ol>

      {panelOpen && shownAgreement && (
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
              const fresh = await loadServer();
              if (fresh.state.surface !== 'enabled' || fresh.state.readable === false) return 'unreadable';
              const d = fresh.state.decision;
              if (!d || d.state === 'unreadable') return 'unreadable';
              const ok = d.allowed === true && d.acceptedVersion === shownAgreement.version;
              if (ok) { setPanelOpen(false); setNotice({ ok: true, text: 'The acceptance was recorded for your company.' }); }
              return ok ? 'accepted' : 'not_accepted';
            }}
            onClose={() => setPanelOpen(false)}
          />
        </div>
      )}
      {g && (
        <SalesNavAgreementHistory companyId={companyId} history={history}
          canWithdraw={serverAdmin && history?.state === 'ok' && history.audience === 'company_admin'} onChanged={async () => { await loadServer(); }} />
      )}
      {/* 060 (owner D-3 changed): Team seats - the SERVER-confirmed Company Admin attests its team's seats */}
      {serverAdmin && <SalesNavTeamSeatsPanel companyId={companyId} />}
    </section>
  );
}
