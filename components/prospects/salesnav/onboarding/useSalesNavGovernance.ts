/**
 * UAT-15/-16 (owner 2026-12-06): ONE customer-agreement (TPIG) state per page, shared by the onboarding checklist and
 * the integration settings page's "Customer agreement" section, so an acceptance or a withdrawal in one is what the
 * other shows - never a second, stale read.
 *
 * Reads only the existing routes (onboardingClient.ts loadGovernance / loadSalesNavHistory). Behaviour moved here
 * unchanged from SalesNavOnboardingChecklist:
 *   - N4: `lastEnabled` is the last governance view that ANSWERED; an open agreement form keeps it while a re-read
 *     fails, so the admin can retry with the SAME attempt. Steps always use the live read (`gov`).
 *   - history is read only while the TPIG surface is enabled.
 *   - F7(c) / N4 (reReadAcceptance): "accepted" is shown ONLY from a re-read decision that answered, for THAT version.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  type GovernanceLoad, type HistoryLoad, loadGovernance, loadSalesNavHistory, refusalText, requestSalesNavAcceptance,
} from './onboardingClient';

export interface SalesNavGovernance {
  readonly gov: GovernanceLoad;
  readonly lastEnabled: GovernanceLoad | null;
  readonly history: HistoryLoad | null;
  reload: () => Promise<GovernanceLoad>;
}

const LOADING: GovernanceLoad = { state: { surface: 'loading' }, authorityDeclaration: null };

/** autoLoad false = the owner decides when to read (the checklist reads it together with /setup). */
export function useSalesNavGovernance(companyId: string, { autoLoad = true }: { autoLoad?: boolean } = {}): SalesNavGovernance {
  const [gov, setGov] = useState<GovernanceLoad>(LOADING);
  const [lastEnabled, setLastEnabled] = useState<GovernanceLoad | null>(null);
  const [history, setHistory] = useState<HistoryLoad | null>(null);

  const reload = useCallback(async (): Promise<GovernanceLoad> => {
    const g = await loadGovernance(companyId);
    setGov(g);
    if (g.state.surface === 'enabled' && g.state.readable) setLastEnabled(g);
    setHistory(g.state.surface === 'enabled' ? await loadSalesNavHistory(companyId) : null);
    return g;
  }, [companyId]);

  useEffect(() => { if (autoLoad) void reload(); }, [autoLoad, reload]);

  return { gov, lastEnabled, history, reload };
}

/** F7(c) / N4: re-read, then 'accepted' ONLY when the server now shows THIS version accepted. */
export async function reReadAcceptance(reload: () => Promise<GovernanceLoad>, version: string): Promise<'accepted' | 'not_accepted' | 'unreadable'> {
  const fresh = await reload();
  if (fresh.state.surface !== 'enabled' || fresh.state.readable === false) return 'unreadable';
  const d = fresh.state.decision;
  if (!d || d.state === 'unreadable') return 'unreadable';
  return d.allowed === true && d.acceptedVersion === version ? 'accepted' : 'not_accepted';
}

/** "Ask a Company Admin to accept" (the existing request route), in the page's words. */
export async function requestAdminAcceptanceNotice(companyId: string): Promise<{ ok: boolean; text: string }> {
  const out = await requestSalesNavAcceptance(companyId);
  return out.outcome === 'done'
    ? { ok: true, text: 'Your Company Admins were asked to review the Sales Navigator agreement.' }
    : out.outcome === 'unknown'
      ? { ok: false, text: "We couldn't confirm the request was sent. Please try again." }
      : { ok: false, text: refusalText(out.code) };
}
