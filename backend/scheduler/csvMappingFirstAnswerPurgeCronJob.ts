/**
 * D-1 (owner option (a), 2026-12-08) — the purge of expired CSV mapping first answers, as a cron step.
 *
 * Deletes ONLY api_idempotency_keys rows of scope 'csv_mapping_first_answer' older than
 * CSV_MAPPING_FIRST_ANSWER_TTL_DAYS (purgeExpiredCsvMappingFirstAnswers). Expiry is already enforced at READ time,
 * so this is storage hygiene: a late or skipped run never lets an expired answer be reused.
 *
 * THE TRAP (memory rule, PL-203): shouldRunCronJob consults getIntentGate first, whose activity gate never opens
 * (recordUserActivity has no callers). JOB_KEY is therefore in ALWAYS_RUN_JOBS (intentExecutionService.ts); the
 * admin override, usage overlay and the daily interval still apply.
 */
import { purgeExpiredCsvMappingFirstAnswers, type FirstAnswerPurgeResult } from '../services/leadMapping/mappingFirstAnswerCache';

export const CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY = 'csvMappingFirstAnswerPurge' as const;
export const CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS = 24 * 60 * 60_000;

export type CsvMappingFirstAnswerPurgeCronOutcome =
  | { readonly ran: false; readonly reason: 'not_due'; readonly lastRunMs: number }
  | { readonly ran: true; readonly ok: boolean; readonly lastRunMs: number; readonly result?: FirstAnswerPurgeResult; readonly error?: string };

export interface CsvMappingFirstAnswerPurgeCronDeps {
  readonly shouldRun: (jobKey: string, baseIntervalMs: number, lastRunMs: number) => boolean;
  readonly run?: () => Promise<FirstAnswerPurgeResult>;
  readonly nowMs?: () => number;
  readonly log?: (line: string) => void;
}

/** One cron cycle's step. Never throws. */
export async function runCsvMappingFirstAnswerPurgeCronStep(
  lastRunMs: number,
  deps: CsvMappingFirstAnswerPurgeCronDeps,
): Promise<CsvMappingFirstAnswerPurgeCronOutcome> {
  let due = false;
  try {
    due = deps.shouldRun(CSV_MAPPING_FIRST_ANSWER_PURGE_JOB_KEY, CSV_MAPPING_FIRST_ANSWER_PURGE_INTERVAL_MS, lastRunMs);
  } catch {
    due = false;
  }
  if (!due) return { ran: false, reason: 'not_due', lastRunMs };
  const started = (deps.nowMs ?? Date.now)();
  const log = deps.log ?? ((l: string) => console.log(l));
  try {
    const result = await (deps.run ?? (() => purgeExpiredCsvMappingFirstAnswers()))();
    try { log(`[cron] csvMappingFirstAnswerPurge ${JSON.stringify(result)}`); } catch { /* logging never decides */ }
    return { ran: true, ok: result.ok, lastRunMs: started, result };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    try { log(`[cron] csvMappingFirstAnswerPurge error ${error}`); } catch { /* logging never decides */ }
    return { ran: true, ok: false, lastRunMs: started, error };
  }
}
