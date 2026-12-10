/**
 * Sales Navigator READINESS SUMMARY for the operational page (/prospects/salesnav, UAT-20/23/24, 2026-12-06).
 *
 * Compact: "Ready to submit" / "Not ready" and, when not ready, every open prerequisite BY NAME with its reason, who
 * is responsible, the next action, internal vs external, and a direct link to the matching section of the settings
 * page. Setup itself (agreement, extension sign-in, revoke, allocation, seats) lives on
 * /settings/integrations/sales-navigator - this component only reports.
 *
 * Source: THE state machine (onboarding/onboardingSteps.ts buildOnboardingSteps / submissionEnabled), fed from the
 * same reads the setup checklist uses (the extension's own status, the page's GET /api/salesnav/setup answer, the
 * TPIG governance read). Read-only: nothing here accepts, pairs, revokes or enables anything.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { probeProductWithRetry, requestProductExtensionStatus, type ProductExtensionStatus } from '@/hooks/useExtensionBridge';
import { type GovernanceLoad, loadGovernance } from '../onboarding/onboardingClient';
import { buildOnboardingSteps, type SetupState, submissionEnabled } from '../onboarding/onboardingSteps';
import type { SalesNavAccountReadinessSignal } from '../onboarding/readinessTypes';
import { DEPENDENCY_LABEL, operationalReadiness, RESPONSIBLE_LABEL, SALESNAV_SETTINGS_PATH } from './operationalReadiness';

export interface SalesNavReadinessSummaryProps {
  companyId: string;
  setupState: SetupState;
  accountSignal?: SalesNavAccountReadinessSignal;
  /** Display-only role; the server's Company Admin answer wins when it has one (inside the state machine). */
  isCompanyAdmin?: boolean;
  /** CT gap E-2 / #503: the server-resolved signed-in user id (null = not comparable). */
  currentUserId?: string | null;
  /** true ONLY when the state machine's submissionEnabled says so. */
  onSubmissionChange?: (enabled: boolean) => void;
  /** "Check again" also re-reads the page's /setup. */
  onRefreshSetup?: () => Promise<void> | void;
  /** Tests only. */
  probe?: (product: 'salesnav') => Promise<ProductExtensionStatus>;
  /** Tests only: the bounded re-read schedule (defaults to the bridge's). */
  retryDelaysMs?: readonly number[];
}

export default function SalesNavReadinessSummary({
  companyId, setupState, accountSignal, isCompanyAdmin = false, currentUserId = null, onSubmissionChange, onRefreshSetup,
  probe = requestProductExtensionStatus, retryDelaysMs,
}: SalesNavReadinessSummaryProps) {
  const [ext, setExt] = useState<ProductExtensionStatus | null>(null);
  const [gov, setGov] = useState<GovernanceLoad>({ state: { surface: 'loading' }, authorityDeclaration: null });
  const [checking, setChecking] = useState(false);

  // G review of ffed85885 (6): the extension is read on the bridge's bounded re-read schedule (probeProductWithRetry),
  // so a pending / not-yet-listening answer is re-read instead of staying "Still being checked" until Check again.
  // Only the newest read may update.
  const extSeq = useRef(0);
  const refresh = useCallback(async (refreshPage: boolean) => {
    const seq = ++extSeq.current;
    const show = (s: ProductExtensionStatus) => { if (seq === extSeq.current) setExt(s); };
    setExt(null);
    await Promise.all([
      (async () => {
        // the final answer is shown from the return value too (probeProductWithRetry already shows it; a page-level test
        // double of the bridge returns it without calling onUpdate)
        try { show(await probeProductWithRetry(probe, 'salesnav', null, show, retryDelaysMs)); } catch { show({ detected: false }); }
      })(),
      (async () => { setGov(await loadGovernance(companyId)); })(),
      refreshPage && onRefreshSetup ? Promise.resolve(onRefreshSetup()) : Promise.resolve(),
    ]);
  }, [companyId, probe, onRefreshSetup, retryDelaysMs]);
  // mount (and company change) only: the page already read /setup
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void refresh(false); }, [companyId]);

  const steps = useMemo(() => buildOnboardingSteps({
    companyId, extension: ext, setup: setupState, governance: gov.state, account: accountSignal, isCompanyAdmin, currentUserId,
  }), [companyId, ext, setupState, gov.state, accountSignal, isCompanyAdmin, currentUserId]);
  const enabled = submissionEnabled(steps);
  useEffect(() => { onSubmissionChange?.(enabled); }, [enabled, onSubmissionChange]);
  const r = operationalReadiness(steps);

  async function checkAgain() {
    setChecking(true);
    try { await refresh(true); } finally { setChecking(false); }
  }

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="sn-readiness-summary" data-state={r.state}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Readiness</h2>
          <p className={`mt-1 text-sm font-medium ${r.state === 'ready' ? 'text-green-800' : r.state === 'checking' ? 'text-gray-600' : 'text-amber-800'}`} data-testid="sn-readiness-verdict">
            {r.state === 'ready' ? 'Ready: you can submit a saved lead list.'
              : r.state === 'checking' ? 'Checking whether you can submit a saved lead list…'
                : `Not ready: ${r.open.length} prerequisite${r.open.length === 1 ? ' is' : 's are'} still open.`}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button type="button" disabled={checking} onClick={() => { void checkAgain(); }} data-testid="sn-readiness-check-again"
            className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 disabled:opacity-50">
            {checking ? 'Checking…' : 'Check again'}
          </button>
          <a href={SALESNAV_SETTINGS_PATH} data-testid="sn-settings-link"
            className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm font-medium text-purple-700 hover:bg-purple-50">
            Sales Navigator settings
          </a>
        </div>
      </div>

      {r.open.length > 0 && (
        <ul className="mt-4 space-y-3" data-testid="sn-open-prerequisites">
          {r.open.map((l) => (
            <li key={l.id} data-testid={`sn-prereq-${l.id}`} data-responsible={l.responsible} data-dependency={l.dependency}
              className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <p className="font-semibold" data-testid={`sn-prereq-${l.id}-name`}>{l.name}</p>
              <p data-testid={`sn-prereq-${l.id}-reason`}>{l.reason}</p>
              <p className="text-amber-800" data-testid={`sn-prereq-${l.id}-next`}>Next: {l.nextAction}</p>
              <p className="text-xs text-amber-700">
                Responsible: <span data-testid={`sn-prereq-${l.id}-responsible`}>{RESPONSIBLE_LABEL[l.responsible]}</span>
                {' · '}Dependency: <span data-testid={`sn-prereq-${l.id}-dependency`}>{DEPENDENCY_LABEL[l.dependency]}</span>
              </p>
              <a href={l.href} data-testid={`sn-prereq-${l.id}-link`} className="mt-1 inline-block text-xs font-medium text-purple-700 hover:underline">
                Open in Sales Navigator settings
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
