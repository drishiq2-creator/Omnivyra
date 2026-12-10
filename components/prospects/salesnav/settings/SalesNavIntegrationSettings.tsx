/**
 * Sales Navigator INTEGRATION SETTINGS (owner UAT-15/-16/-17/-18/-23, 2026-12-06): the separate integration-management
 * surface at /settings/integrations/sales-navigator. The operational page (/prospects/salesnav) keeps lead extraction;
 * setup, agreement, extension sign-in / revocation, accounts and readiness live here.
 *
 * It composes the EXISTING pieces and their existing server reads - no new route, no new state machine:
 *   - GET /api/salesnav/setup (loadSetupState: requireTenantAccess = live membership; readiness; eligibility);
 *   - the TPIG agreement state (useSalesNavGovernance -> /api/integration-governance/agreements + history);
 *   - the Sales Navigator extension's own report (useSalesNavExtensionAuth);
 *   - THE onboarding state machine (buildOnboardingSteps), rendered by SalesNavOnboardingChecklist (layout 'overview').
 *
 * ONE state per concern (UAT-15/-16): the page creates the extension-auth state and the agreement state once and hands
 * the SAME objects to every section that shows them, so a sign-in, a revoke or an acceptance in one section is what
 * every other section shows at once. Each control exists once: extension sign-in + revoke in "Browser extension";
 * read / accept / request / history / withdraw in "Customer agreement"; the checklist links to them in-page.
 *
 * Never green without the real prerequisite: provider authorisation is shown cleared ONLY when the server's legal flag
 * for that route is true; an engine with no known blocker is "checked when you submit", never "Ready".
 */
import ServerSignInPanel, { isServerSignInUiEnabled } from './ServerSignInPanel';
import UnboundMembersPanel from './UnboundMembersPanel';
import AccountAccessPanel from './AccountAccessPanel';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { pairExtensionWithClaimCode, pairProductExtension, requestProductExtensionStatus } from '@/hooks/useExtensionBridge';
import SalesNavAccountsPanel from '@/components/prospects/salesnav/accounts/SalesNavAccountsPanel';
import SalesNavReadinessPanel from '../SalesNavReadinessPanel';
import { useSalesNavExtensionAuth } from '../useSalesNavExtensionAuth';
import { acceptSalesNavRestriction, SalesNavApiError, type SalesNavReadinessReason } from '../salesNavClient';
import SalesNavOnboardingChecklist from '../onboarding/SalesNavOnboardingChecklist';
import { SalesNavAgreementHistory, SalesNavAgreementPanel } from '../onboarding/SalesNavAgreementPanel';
import { loadSetupState } from '../onboarding/onboardingClient';
import { buildOnboardingSteps, ENGINE_REASON_TEXT, type SetupState, STATUS_LABEL } from '../onboarding/onboardingSteps';
import type { OnboardingStep, SalesNavAccountReadinessSignal } from '../onboarding/readinessTypes';
import { reReadAcceptance, requestAdminAcceptanceNotice, type SalesNavGovernance, useSalesNavGovernance } from '../onboarding/useSalesNavGovernance';

export const SN_SECTION_ANCHORS = Object.freeze({ extension: 'sn-browser-extension', agreement: 'sn-customer-agreement' });
const LINKS = { extension: `#${SN_SECTION_ANCHORS.extension}`, agreement: `#${SN_SECTION_ANCHORS.agreement}` };

export interface SalesNavIntegrationSettingsProps {
  companyId: string;
  /** The selected company's name (CompanyContext), for display and the revoke confirmation. */
  companyName?: string | null;
  /** The signed-in user's display name (CompanyContext). */
  userName?: string | null;
  /** canSeeRevokeAdminControls (display only; the server re-checks every role). */
  isCompanyAdmin: boolean;
  /**
   * G B-1: may this viewer ACCEPT company agreements (the LinkedIn notice)? Company Admin of the company ONLY - a platform
   * Super Admin sees the revoke controls (isCompanyAdmin) but has no routine company-level role, and the server refuses
   * it (403 COMPANY_ADMIN_REQUIRED). Display only; the server re-checks.
   */
  canAcceptCompanyAgreements?: boolean;
  /** The server-resolved Omnivyra user id (userIdSource 'server'), else null - never compared otherwise. */
  currentUserId: string | null;
  /** Tests only. */
  probe?: typeof requestProductExtensionStatus;
  pair?: typeof pairExtensionWithClaimCode;
  retryDelaysMs?: readonly number[];
}

function Section({ id, anchor, title, testId, children }: { id: string; anchor?: string; title: string; testId: string; children: React.ReactNode }) {
  return (
    <section id={anchor ?? `sn-${id}`} data-sn-settings-section={id} data-testid={testId} className="scroll-mt-6 space-y-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">{title}</h2>
      {children}
    </section>
  );
}

const CARD = 'rounded-2xl border border-gray-200 bg-white p-6 shadow-sm';

export default function SalesNavIntegrationSettings({
  companyId, companyName = null, userName = null, isCompanyAdmin, canAcceptCompanyAgreements = false, currentUserId, probe = requestProductExtensionStatus,
  pair = pairProductExtension, retryDelaysMs,
}: SalesNavIntegrationSettingsProps) {
  const [setup, setSetup] = useState<SetupState>({ state: 'loading' });
  const loadSetup = useCallback(async () => { setSetup(await loadSetupState(companyId)); }, [companyId]);
  useEffect(() => { void loadSetup(); }, [loadSetup]);

  // UAT-16: THE extension-auth state and THE agreement state of this page
  const extensionAuth = useSalesNavExtensionAuth({ probe, retryDelaysMs });
  const governance = useSalesNavGovernance(companyId);

  const accountSignal = setup.state === 'ok'
    ? setup.setup.eligibility?.accountReadiness as SalesNavAccountReadinessSignal | undefined : undefined;
  const steps = useMemo(() => buildOnboardingSteps({
    companyId, extension: extensionAuth.status, setup, governance: governance.gov.state, account: accountSignal, isCompanyAdmin, currentUserId,
  }), [companyId, extensionAuth.status, setup, governance.gov.state, accountSignal, isCompanyAdmin, currentUserId]);
  const readiness = setup.state === 'ok' ? setup.setup.readiness : undefined;

  return (
    <div className="space-y-8">
      <Section id="company" title="Company & you" testId="sn-settings-company">
        <CompanyAndYou companyName={companyName} userName={userName} setup={setup} governance={governance} isCompanyAdmin={isCompanyAdmin} />
      </Section>

      <Section id="agreement" anchor={SN_SECTION_ANCHORS.agreement} title="Customer agreement" testId="sn-settings-agreement">
        <AgreementSection companyId={companyId} governance={governance} steps={steps} />
        <LinkedInNoticeAck companyId={companyId} setup={setup} onChanged={loadSetup} isCompanyAdmin={canAcceptCompanyAgreements} />
      </Section>

      <Section id="extension" anchor={SN_SECTION_ANCHORS.extension} title="Browser extension" testId="sn-settings-extension">
        <SalesNavReadinessPanel companyId={companyId} readiness={readiness} bound={setup.state === 'ok' ? setup.setup.bound : null}
          isCompanyAdmin={isCompanyAdmin} currentUserId={currentUserId} extensionAuth={extensionAuth} pair={pair} variant="extension"
          revokeDefaultProduct="salesnav" onPaired={loadSetup} {...(companyName ? { companyName } : {})} />
      </Section>

      {/* C9: the server-browser sign-in - default OFF (NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED), button only when the
          RPA gate is open; the token route and the worker re-check everything */}
      {isServerSignInUiEnabled() && (
        <Section id="server-signin" title="Secure browser sign-in" testId="sn-settings-server-signin">
          <ServerSignInPanel companyId={companyId} isCompanyAdmin={isCompanyAdmin} />
        </Section>
      )}

      <Section id="accounts" title="Accounts, seats & allowance" testId="sn-settings-accounts">
        <SalesNavAccountsPanel companyId={companyId} isCompanyAdmin={isCompanyAdmin} currentUserId={currentUserId} />
        {/* G N-3 / brief §3: a Company Admin releases a LinkedIn account no user here is linked to (the server re-checks) */}
        <UnboundMembersPanel companyId={companyId} isCompanyAdmin={isCompanyAdmin} />
        {/* SN B3: invitations + usage grants. Company Admin of THIS company only (canAcceptCompanyAgreements: a platform
            Super Admin has no company role and every route refuses it); display only, the routes re-check */}
        <AccountAccessPanel companyId={companyId} isCompanyAdmin={canAcceptCompanyAgreements} />
      </Section>

      <Section id="provider" title="Provider authorisation & execution readiness" testId="sn-settings-provider">
        <ProviderReadiness setup={setup} />
      </Section>

      <Section id="outstanding" title="Outstanding prerequisites" testId="sn-settings-outstanding">
        <SalesNavOnboardingChecklist companyId={companyId} isCompanyAdmin={isCompanyAdmin} currentUserId={currentUserId}
          accountSignal={accountSignal} setupState={setup} onRefreshSetup={loadSetup}
          extensionAuth={extensionAuth} governance={governance} layout="overview" links={LINKS} />
      </Section>
    </div>
  );
}

// -- Company & you ------------------------------------------------------------------------------------------------

function CompanyAndYou({ companyName, userName, setup, governance, isCompanyAdmin }: {
  companyName: string | null; userName: string | null; setup: SetupState; governance: SalesNavGovernance; isCompanyAdmin: boolean;
}) {
  const g = governance.gov.state;
  const membership = setup.state === 'loading' ? 'Checking…'
    : setup.state === 'ok' ? 'Omnivyra verified that you are an active member of this company.'
      : setup.state === 'not_member' ? 'You are not an active member of this company. Ask a Company Admin of this company to add you, then reload.'
        : "We couldn't check your membership right now. Reload the page to try again.";
  // the SERVER's Company Admin answer wins; the page role is display only and said to be so
  const authority = g.surface === 'loading' ? 'Checking…'
    : g.surface === 'enabled' && g.isCompanyAdmin === true ? 'You are a Company Admin of this company: you can accept company agreements and manage extension sessions for its members.'
      : g.surface === 'enabled' && g.isCompanyAdmin === false ? 'You are not a Company Admin of this company. A Company Admin accepts company agreements; you can ask one to.'
        : isCompanyAdmin ? 'Your role shows Company Admin controls here. Omnivyra re-checks your authority on every change.'
          : 'Your role does not include Company Admin controls here. Omnivyra re-checks your authority on every change.';
  return (
    <dl className={`${CARD} grid grid-cols-1 gap-3 text-sm sm:grid-cols-[12rem_1fr]`}>
      <dt className="font-medium text-gray-900">Company</dt>
      <dd className="text-gray-700" data-testid="sn-settings-company-name">{companyName || 'This company'}</dd>
      <dt className="font-medium text-gray-900">You</dt>
      <dd className="text-gray-700" data-testid="sn-settings-user">{userName || 'The signed-in Omnivyra user'}</dd>
      <dt className="font-medium text-gray-900">Membership</dt>
      <dd className="text-gray-700" data-testid="sn-settings-membership">{membership}</dd>
      <dt className="font-medium text-gray-900">Company Admin authority</dt>
      <dd className="text-gray-700" data-testid="sn-settings-authority">{authority}</dd>
    </dl>
  );
}

// -- Customer agreement -------------------------------------------------------------------------------------------

function StepLine({ step }: { step: OnboardingStep | undefined }) {
  if (!step) return null;
  return (
    <div className="space-y-1 text-sm text-gray-700" data-testid={`sn-agreement-step-${step.id}`} data-status={step.status}>
      <p className="font-medium text-gray-900">{step.title}: <span className="font-normal">{STATUS_LABEL[step.status]}</span></p>
      {step.detail.map((d) => <p key={d}>{d}</p>)}
      {step.whyUnavailable && <p>{step.whyUnavailable}</p>}
      {step.nextAction && <p className="font-medium">Next: {step.nextAction}</p>}
    </div>
  );
}

function AgreementSection({ companyId, governance, steps }: { companyId: string; governance: SalesNavGovernance; steps: OnboardingStep[] }) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const { gov, lastEnabled, history, reload } = governance;
  const g = gov.state.surface === 'enabled' ? gov.state : null;
  // N4: an open form keeps the last view that answered while a re-read fails
  const shown = g ?? (lastEnabled?.state.surface === 'enabled' ? lastEnabled.state : null);
  const agreement = g?.agreement ?? shown?.agreement ?? null;
  const presented = steps.find((s) => s.id === 'agreement_presented');
  const accepted = steps.find((s) => s.id === 'agreement_accepted');
  const serverAdmin = g?.isCompanyAdmin === true;
  const presentable = presented?.status === 'complete' && !!agreement;
  const askAdmin = accepted?.action?.kind === 'request_admin_acceptance';

  return (
    <div className={`${CARD} space-y-4`}>
      <StepLine step={presented} />
      <StepLine step={accepted} />
      {notice && <p role={notice.ok ? 'status' : 'alert'} data-testid="sn-agreement-notice" className={`text-sm ${notice.ok ? 'text-gray-700' : 'text-red-700'}`}>{notice.text}</p>}
      <div className="flex flex-wrap gap-2">
        {presentable && (
          <button type="button" onClick={() => setOpen((o) => !o)} data-testid="sn-agreement-open"
            className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">
            {open ? 'Hide the agreement' : serverAdmin && accepted?.action?.kind === 'review_agreement' ? 'Review and accept' : 'Read the agreement'}
          </button>
        )}
        {askAdmin && (
          <button type="button" data-testid="sn-agreement-request-admin" onClick={() => { void requestAdminAcceptanceNotice(companyId).then(setNotice); }}
            className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Ask a Company Admin to accept</button>
        )}
      </div>
      {open && agreement && (
        <SalesNavAgreementPanel
          companyId={companyId}
          agreement={agreement}
          authorityDeclaration={gov.authorityDeclaration ?? lastEnabled?.authorityDeclaration ?? null}
          canAccept={shown?.isCompanyAdmin === true}
          alreadyAccepted={g?.decision?.allowed === true && g?.decision?.acceptedVersion === agreement.version}
          withdrawnConsentId={shown?.decision?.state === 'withdrawn' ? shown.decision.consentRecordId : null}
          reRead={async () => {
            // F7(c) / N4: accepted is shown ONLY from a re-read decision that answered, for THIS version
            const out = await reReadAcceptance(reload, agreement.version);
            if (out === 'accepted') { setOpen(false); setNotice({ ok: true, text: 'The acceptance was recorded for your company.' }); }
            return out;
          }}
          onClose={() => setOpen(false)}
        />
      )}
      {g && (
        <SalesNavAgreementHistory companyId={companyId} history={history}
          canWithdraw={serverAdmin && history?.state === 'ok' && history.audience === 'company_admin'} onChanged={async () => { await reload(); }} />
      )}
    </div>
  );
}

// -- the LinkedIn notice acknowledgement (moved here from /prospects/salesnav, 2026-12-06) -----------------------

/**
 * The user reads the EXACT LinkedIn notice (setup.ack) and accepts it for the company; the acceptance records the SHOWN
 * version and fingerprint (POST /api/salesnav/ack via acceptSalesNavRestriction). Same conditions as on the old
 * operational page: never offered under the legal stop (the server refuses /ack); an unreadable acceptance state is
 * "couldn't check", never "not accepted"; nothing is offered once accepted.
 * SN B1: the acceptance is company-wide and the server records it only for a Company Admin, so a non-admin is shown the
 * notice with a neutral "Your Company Admin completes this step" line and is never offered Accept.
 */
function LinkedInNoticeAck({ companyId, setup, onChanged, isCompanyAdmin }: {
  companyId: string; setup: SetupState; onChanged: () => Promise<void>; isCompanyAdmin: boolean;
}) {
  const [agreed, setAgreed] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (setup.state !== 'ok') return null;
  const s = setup.setup;
  const legalStop = s.gate?.allowed !== true && s.gate?.reason === 'legal_not_cleared';
  if (legalStop || s.acked === true) return null;

  async function accept() {
    setAccepting(true); setError(null);
    try {
      await acceptSalesNavRestriction(companyId, { version: s.ack.version, textSha256: s.ack.textSha256 });
    } catch (e) {
      setError(e instanceof SalesNavApiError && e.code === 'ACK_TEXT_STALE'
        ? 'The notice changed while you were reading it. Please read the new text.'
        : e instanceof SalesNavApiError && e.code === 'NOTICE_NOT_FINAL'
          ? 'This notice is not final yet, so it cannot be accepted. Omnivyra will publish the approved wording.'
          : "We couldn't record your acceptance. Please try again.");
    } finally {
      setAccepting(false); setAgreed(false);
      await onChanged();
    }
  }

  return (
    <div className={CARD} data-testid="ack-panel">
      <h3 className="text-base font-semibold text-gray-900">LinkedIn notice</h3>
      {s.acked === null
        ? <p className="mt-2 text-sm text-amber-700" role="alert">We couldn&apos;t check whether you&apos;ve already accepted this notice. Please try again.</p>
        : (
          <>
            <p className="mt-3 whitespace-pre-line text-sm text-gray-700" data-testid="ack-text">{s.ack.text}</p>
            {!isCompanyAdmin
              ? <p className="mt-4 text-sm text-gray-600" data-testid="ack-admin-only">Your Company Admin completes this step.</p>
              : (
                <>
                  <label className="mt-4 flex items-center gap-2 text-sm text-gray-800">
                    <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                    I have read this and accept it for my company.
                  </label>
                  <button type="button" disabled={!agreed || accepting} onClick={() => { void accept(); }}
                    className="mt-3 rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                    {accepting ? 'Saving…' : 'Accept'}
                  </button>
                </>
              )}
          </>
        )}
      {error && <p className="mt-2 text-sm text-red-700" role="alert">{error}</p>}
    </div>
  );
}

// -- Provider authorisation & execution readiness -----------------------------------------------------------------

type ProviderTone = 'ready' | 'info' | 'legal' | 'blocked' | 'unknown' | 'checking';
const PROVIDER_TONE_LABEL: Record<ProviderTone, string> = {
  ready: 'Cleared', info: 'No known blocker', legal: 'Waiting on legal clearance', blocked: 'Blocked', unknown: "Couldn't check", checking: 'Checking…',
};
const PROVIDER_TONE_CLASS: Record<ProviderTone, string> = {
  ready: 'bg-green-50 text-green-800 border-green-200',
  info: 'bg-blue-50 text-blue-800 border-blue-200',
  legal: 'bg-gray-100 text-gray-700 border-gray-200',
  blocked: 'bg-amber-50 text-amber-800 border-amber-200',
  unknown: 'bg-amber-50 text-amber-800 border-amber-200',
  checking: 'bg-gray-50 text-gray-600 border-gray-200',
};
const LEGAL_WHO = 'Omnivyra legal / LinkedIn (provider)';
const LEGAL_TEXT = "Legal clearance is outstanding: Omnivyra has not completed its legal review of LinkedIn's terms for this use, and LinkedIn's permission (or a LinkedIn-approved mechanism) is not in place.";
const LEGAL_NEXT = 'Nothing for your company to do. Omnivyra switches each route on once it is cleared; this page updates when it is cleared.';
/** Who acts on each of the server's closed reasons (readiness.ts). */
const REASON_WHO: Record<SalesNavReadinessReason, string> = {
  legal_not_cleared: LEGAL_WHO, notice_not_accepted: 'Your Company Admin', tenant_flag_off: 'Omnivyra', notice_not_final: 'Omnivyra (legal)',
  gate_not_checked: 'Omnivyra', governance_off: 'Omnivyra', provider_agreement_draft: 'Omnivyra (legal)',
  provider_agreement_unavailable: 'Omnivyra', browser_login_disabled: 'Omnivyra',
};

function ProviderLine({ id, title, tone, children }: { id: string; title: string; tone: ProviderTone; children: React.ReactNode }) {
  return (
    <li className="flex flex-col gap-1 border-t border-gray-100 py-3 first:border-t-0 sm:flex-row sm:items-start sm:gap-4" data-testid={`sn-provider-${id}`} data-tone={tone}>
      <div className="w-64 shrink-0 text-sm font-medium text-gray-900">{title}</div>
      <div className="flex-1 space-y-1 text-sm text-gray-700">
        <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${PROVIDER_TONE_CLASS[tone]}`}>{PROVIDER_TONE_LABEL[tone]}</span>
        {children}
      </div>
    </li>
  );
}

function ProviderReadiness({ setup }: { setup: SetupState }) {
  const r = setup.state === 'ok' ? setup.setup.readiness : undefined;
  const pa = r?.providerAuthorisation;
  const routes = [['extension', 'Provider authorisation: Chrome extension'], ['playwright', "Provider authorisation: Omnivyra's managed browser"]] as const;
  const engines = [['chrome', 'Execution: Chrome extension'], ['playwright', "Execution: Omnivyra's managed browser (Playwright)"]] as const;
  const noRead = setup.state === 'loading' ? 'checking' : 'unknown';
  // follow-up 2026-12-06: the legal stop is explained ONCE for the whole section; each line is a short status row
  const legalApplies = (!!pa && (pa.extension === false || pa.playwright === false))
    || engines.some(([k]) => r?.engines?.[k]?.status === 'unavailable' && Array.isArray(r.engines[k].reasons) && r.engines[k].reasons.includes('legal_not_cleared'));
  return (
    <div className={CARD}>
      <p className="text-sm text-gray-600">
        Provider authorisation is Omnivyra&apos;s decision per route, separate from your company&apos;s agreement.
      </p>
      {legalApplies && (
        <div className="mt-3 rounded-xl border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700" data-testid="sn-provider-legal-note">
          <p>{LEGAL_TEXT}</p>
          <p className="mt-1 text-xs text-gray-500">Who acts: {LEGAL_WHO} · Outside your company</p>
          <p className="mt-1 font-medium">Next: {LEGAL_NEXT}</p>
        </div>
      )}
      <ul className="mt-3">
        {routes.map(([k, title]) => {
          if (!pa || typeof pa[k] !== 'boolean') {
            return <ProviderLine key={k} id={`auth-${k}`} title={title} tone={noRead}><p>{noRead === 'checking' ? 'Checking…' : "We couldn't check this right now. Reload the page to try again."}</p></ProviderLine>;
          }
          if (pa[k] === true) return <ProviderLine key={k} id={`auth-${k}`} title={title} tone="ready"><p>Omnivyra has cleared Sales Navigator use through this route.</p></ProviderLine>;
          return (
            <ProviderLine key={k} id={`auth-${k}`} title={title} tone="legal">{null}</ProviderLine>
          );
        })}
        {engines.map(([k, title]) => {
          const e = r?.engines?.[k];
          if (!e || !Array.isArray(e.reasons)) {
            return <ProviderLine key={k} id={`engine-${k}`} title={title} tone={noRead}><p>{noRead === 'checking' ? 'Checking…' : "We couldn't check this right now. Reload the page to try again."}</p></ProviderLine>;
          }
          if (e.status !== 'unavailable') {
            return <ProviderLine key={k} id={`engine-${k}`} title={title} tone="info"><p>No blocker is known. Omnivyra checks this engine again when you submit a list; it is never shown as ready in advance.</p></ProviderLine>;
          }
          const legal = e.reasons.includes('legal_not_cleared');
          const others = e.reasons.filter((x) => x !== 'legal_not_cleared');
          return (
            <ProviderLine key={k} id={`engine-${k}`} title={title} tone={legal ? 'legal' : 'blocked'}>
              {others.length > 0 && (
                <ul className="list-disc pl-5">
                  {others.map((x) => <li key={x}>{ENGINE_REASON_TEXT[x] ?? 'Omnivyra could not say why right now.'} Who acts: {REASON_WHO[x] ?? 'Omnivyra'}.</li>)}
                </ul>
              )}
              {!legal && others.length === 0 && <p>Omnivyra could not say why right now. Who acts: Omnivyra.</p>}
              {!legal && <p className="font-medium">Next: {others.includes('notice_not_accepted') ? 'A Company Admin acknowledges the LinkedIn notice when it is offered.' : 'Nothing for your company to do; Omnivyra acts.'}</p>}
            </ProviderLine>
          );
        })}
      </ul>
    </div>
  );
}
