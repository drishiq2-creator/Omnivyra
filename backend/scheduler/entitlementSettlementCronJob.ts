/**
 * ENTITLEMENT settlement sweep as a cron step (Runtime Control Tower, Agent C, 2026-11-29; register decision C-O6).
 *
 * The BACKSTOP for the plan-claim register (usage_meter_claims, 20270315000040): every terminal write of a
 * community_ai_actions row already settles its claim, but a crash between the write and the settle, or a write path
 * that does not settle (a DB-side reaper), leaves the claim 'reserved'/'held' (still counted, never lost). This step
 * settles those claims from the WORK ROW (runEntitlementSettlementSweep). It only settles existing claims - it never
 * reserves, never sends, never re-sends - so it is ON by default; it is inert until 0040 is applied (the read fails,
 * nothing is done). Off switch (strict): ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED === 'true'.
 *
 * THE TRAP (memory rule): shouldRunCronJob consults getIntentGate first, whose activity gate never opens
 * (recordUserActivity has no callers). JOB_KEY is therefore in ALWAYS_RUN_JOBS (intentExecutionService.ts); the
 * admin override, usage overlay and interval still apply.
 */
import { runEntitlementSettlementSweep, type SettlementSweepResult } from '../services/entitlement/entitlementDecision';

export const ENTITLEMENT_SETTLEMENT_JOB_KEY = 'entitlementSettlementSweep' as const;
export const ENTITLEMENT_SETTLEMENT_OFF_SWITCH = 'ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED' as const;
export const ENTITLEMENT_SETTLEMENT_INTERVAL_MS = 10 * 60_000;

/** OFF only when the switch is exactly 'true'; an unreadable environment keeps the (settle-only) sweep ON. */
export function entitlementSettlementSweepDisabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return env[ENTITLEMENT_SETTLEMENT_OFF_SWITCH] === 'true';
  } catch {
    return false;
  }
}

export type EntitlementSettlementCronOutcome =
  | { readonly ran: false; readonly reason: 'switch_off' | 'not_due'; readonly lastRunMs: number }
  | { readonly ran: true; readonly ok: boolean; readonly lastRunMs: number; readonly result?: SettlementSweepResult; readonly error?: string };

export interface EntitlementSettlementCronDeps {
  readonly env?: Record<string, string | undefined>;
  readonly shouldRun: (jobKey: string, baseIntervalMs: number, lastRunMs: number) => boolean;
  readonly run?: typeof runEntitlementSettlementSweep;
  readonly nowMs?: () => number;
  readonly log?: (line: string) => void;
}

/** One cron cycle's step. Never throws. */
export async function runEntitlementSettlementCronStep(
  lastRunMs: number,
  deps: EntitlementSettlementCronDeps,
): Promise<EntitlementSettlementCronOutcome> {
  if (entitlementSettlementSweepDisabled(deps.env)) return { ran: false, reason: 'switch_off', lastRunMs };
  let due = false;
  try {
    due = deps.shouldRun(ENTITLEMENT_SETTLEMENT_JOB_KEY, ENTITLEMENT_SETTLEMENT_INTERVAL_MS, lastRunMs);
  } catch {
    due = false;
  }
  if (!due) return { ran: false, reason: 'not_due', lastRunMs };
  const started = (deps.nowMs ?? Date.now)();
  const log = deps.log ?? ((l: string) => console.log(l));
  try {
    const result = await (deps.run ?? runEntitlementSettlementSweep)();
    try { log(`[cron] entitlementSettlementSweep ${JSON.stringify(result)}`); } catch { /* logging never decides */ }
    return { ran: true, ok: result.ok, lastRunMs: started, result };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    try { log(`[cron] entitlementSettlementSweep error ${error}`); } catch { /* logging never decides */ }
    return { ran: true, ok: false, lastRunMs: started, error };
  }
}
