/**
 * CONTROL PLANE - the Sales Navigator EXECUTION POLICY input to engine selection (Workstream D, 2026-11-28).
 *
 * A submission is either INTERACTIVE (a person is at the browser, now) or UNATTENDED (a scheduled / recurring /
 * system-initiated request: nobody is there to open the extension). The policy is an INPUT to
 * evaluateEngineEligibility (salesNavEngineSelection.ts) - it never opens a gate, never selects an engine on its own
 * and never bypasses legal/TPIG/RPA-login/worker/session checks; it can only NARROW what the selection may choose.
 *
 *   interactive : unchanged (extension when a live 'salesnav' session of the bound member exists in the standard
 *                 600 s window; else Playwright if eligible; else customer intervention).
 *   unattended  : the extension is a candidate ONLY when a session PROVES it is online now - it states a heartbeat
 *                 (`lastSeenAt`) no older than UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS and not in the future. A
 *                 session without a stated heartbeat, a stale one, or an unreadable presence is NOT online, so an
 *                 unattended run is never routed to (and left waiting on) an extension that is not there. Then
 *                 Playwright ONLY if eligible (all of its own checks), else customer intervention.
 *
 * Mode resolution is CLOSED: only the exact string 'interactive' is interactive; 'scheduled', 'unattended', and any
 * other or missing value resolve to 'unattended' (the stricter rule) - an unknown caller never gets the lenient one.
 */
import type { EngineSelectionDeps, ExtensionPresence } from './salesNavEngineSelection';

export type SalesNavExecutionMode = 'interactive' | 'unattended';
export interface SalesNavExecutionPolicy { readonly mode: SalesNavExecutionMode }

/** An unattended run needs a heartbeat this fresh (the standard interactive window is 600 s). */
export const UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS = 120;

export function resolveSalesNavExecutionPolicy(mode: unknown): SalesNavExecutionPolicy {
  return { mode: mode === 'interactive' ? 'interactive' : 'unattended' };
}

/** A presence session that MAY state its heartbeat (an ISO timestamp); the base port's shape plus one field. */
type SessionWithHeartbeat = { readonly userId: string; readonly product: string | null; readonly lastSeenAt?: unknown };

/** The unattended presence: only sessions that prove a fresh heartbeat. Never throws ('unreadable' stays unreadable). */
export function unattendedPresence(base: ExtensionPresence, now: () => Date = () => new Date()): ExtensionPresence {
  return {
    async liveSessions(organizationId) {
      let live: Awaited<ReturnType<ExtensionPresence['liveSessions']>>;
      try { live = await base.liveSessions(organizationId); } catch { return 'unreadable'; }
      if (live === 'unreadable' || !Array.isArray(live)) return 'unreadable';
      const t = now().getTime();
      return (live as ReadonlyArray<SessionWithHeartbeat>).filter((s) => {
        if (typeof s.lastSeenAt !== 'string') return false;
        const seen = Date.parse(s.lastSeenAt);
        return Number.isFinite(seen) && seen <= t && t - seen <= UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS * 1000;
      }).map((s) => ({ userId: s.userId, product: s.product }));
    },
  };
}

/**
 * The deps evaluateEngineEligibility should run with under `policy`. Interactive returns `deps` unchanged; unattended
 * wraps the presence port (the default presence when none is given) and touches nothing else.
 */
export function withSalesNavExecutionPolicy(
  policy: SalesNavExecutionPolicy, deps: EngineSelectionDeps, defaultPresence: () => ExtensionPresence, now?: () => Date,
): EngineSelectionDeps {
  if (policy?.mode === 'interactive') return deps;
  return { ...deps, presence: unattendedPresence(deps.presence ?? defaultPresence(), now) };
}
