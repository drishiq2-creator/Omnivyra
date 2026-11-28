/**
 * Workstream D - the Community AI scheduler as a cron job (2026-11-28).
 *
 * Before this module the ONLY caller of runCommunityAiScheduler was the manual script scripts/communityAiScheduler.ts;
 * the worker cron never ran it. This is the cron step, behind an explicit env switch that DEFAULTS OFF:
 *
 *   COMMUNITY_AI_SCHEDULER_CRON_ENABLED === 'true'   (strict: unset, '', 'false', 'TRUE', ' true', '1' are OFF)
 *
 * Order of checks per cycle (each tested in communityAiSchedulerCronJob.test.ts):
 *   1. the env switch - OFF: nothing is evaluated, nothing runs, lastRun is unchanged (so turning it on later fires
 *      on the next due cycle, not after a phantom interval);
 *   2. shouldRunCronJob(JOB_KEY, interval, lastRun) - the admin override / usage overlay / interval still apply;
 *   3. runCommunityAiScheduler() - its OWN fail-closed tick gate (platform policy execution_enabled, missing or
 *      unreadable policy = block) and per-row lease/approval stay the authority over what is executed.
 *
 * THE TRAP: shouldRunCronJob consults getIntentGate first, whose activity gate answers "no_active_companies" forever
 * (recordUserActivity has no callers). A new cron job therefore never fires unless its key is in ALWAYS_RUN_JOBS
 * (intentExecutionService.ts). JOB_KEY is listed there; the env switch above is what keeps it OFF by default.
 */
import { runCommunityAiScheduler } from '../services/communityAiScheduler';

export const COMMUNITY_AI_SCHEDULER_JOB_KEY = 'communityAiScheduler' as const;
export const COMMUNITY_AI_SCHEDULER_CRON_SWITCH = 'COMMUNITY_AI_SCHEDULER_CRON_ENABLED' as const;
/** Base cadence (the cron base tick is 15 min by default; this job is due every tick at most). */
export const COMMUNITY_AI_SCHEDULER_INTERVAL_MS = 5 * 60_000;

/** STRICT and fail-closed: only the exact string 'true' enables; an unreadable environment is OFF. */
export function communityAiSchedulerCronEnabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return env[COMMUNITY_AI_SCHEDULER_CRON_SWITCH] === 'true';
  } catch {
    return false;
  }
}

export type CommunityAiCronOutcome =
  | { readonly ran: false; readonly reason: 'switch_off' | 'not_due'; readonly lastRunMs: number }
  | { readonly ran: true; readonly ok: boolean; readonly lastRunMs: number; readonly result?: unknown; readonly error?: string };

export interface CommunityAiCronDeps {
  readonly env?: Record<string, string | undefined>;
  readonly shouldRun: (jobKey: string, baseIntervalMs: number, lastRunMs: number) => boolean;
  readonly run?: typeof runCommunityAiScheduler;
  readonly nowMs?: () => number;
  readonly log?: (line: string) => void;
}

/** One cron cycle's step. Never throws (a scheduler error is logged and the cycle continues). */
export async function runCommunityAiSchedulerCronStep(lastRunMs: number, deps: CommunityAiCronDeps): Promise<CommunityAiCronOutcome> {
  if (!communityAiSchedulerCronEnabled(deps.env)) return { ran: false, reason: 'switch_off', lastRunMs };
  if (!deps.shouldRun(COMMUNITY_AI_SCHEDULER_JOB_KEY, COMMUNITY_AI_SCHEDULER_INTERVAL_MS, lastRunMs)) {
    return { ran: false, reason: 'not_due', lastRunMs };
  }
  const started = (deps.nowMs ?? Date.now)();
  const log = deps.log ?? ((l: string) => console.log(l));
  try {
    const result = await (deps.run ?? runCommunityAiScheduler)();
    try { log(`[cron] communityAiScheduler ${JSON.stringify(result)}`); } catch { /* logging never decides */ }
    return { ran: true, ok: true, lastRunMs: started, result };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    try { log(`[cron] communityAiScheduler error ${error}`); } catch { /* logging never decides */ }
    return { ran: true, ok: false, lastRunMs: started, error };
  }
}
