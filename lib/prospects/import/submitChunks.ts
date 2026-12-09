/**
 * PI-LDB — chunked submission to the existing CSV ingestion route.
 *
 * ─── WHY CHUNKING IS NOT OPTIONAL ─────────────────────────────────────────
 * `/api/lead-ingestion/csv` answers 413 for a batch over `MAX_BATCH_SIZE`
 * (1 000). A real vendor export is larger than that, so a single POST is not a
 * simpler design, it is a broken one.
 *
 * ─── WHY SEQUENTIAL, NOT PARALLEL ─────────────────────────────────────────
 * The orchestrator resolves identity: two chunks carrying the same person at
 * the same time is precisely the race worth not inventing for a progress bar
 * that finishes sooner. Chunks go one at a time.
 *
 * ─── ONE RUN ID FOR THE WHOLE IMPORT ──────────────────────────────────────
 * The route dedup-keys its telemetry on `ingestionRunId`
 * (`dedupKey: 'lead.ingestion_batch:' + ingestionRunId`), so sharing one id
 * across chunks makes the import ONE unit of work in the audit trail rather
 * than N unrelated batches. A RETRY deliberately uses a NEW id: it is a new
 * decision by the operator and should be visible as one.
 */

import type { ImportOutcome } from './types';
import type { ImportFileReference } from './importFileReference';
import { needsAttention } from '@/lib/leadIntelligence/projectionResult';

/**
 * The ceiling the route enforces. Restated so the client never provokes a 413.
 *
 * D4 (owner ruling, 2026-11-07): 100. It MUST equal
 * `backend/services/leadIngestion/orchestrator.ts`'s `MAX_BATCH_SIZE`; this is
 * a client bundle, so it cannot import the server module to find out, and a
 * test pins the equality instead. A larger file is still fully importable: it
 * is submitted as ceil(n/100) sequential chunks under one ingestion run id,
 * which is what makes progress idempotent and recoverable.
 */
export const MAX_BATCH_SIZE = 100;

/** Progress as the submitter knows it. Counts only — never a row payload. */
export interface SubmitProgress {
  chunksTotal: number;
  chunksDone: number;
  recordsTotal: number;
  recordsSent: number;
  succeeded: number;
  failed: number;
}

export interface SubmitArgs {
  companyId: string;
  records: ReadonlyArray<Record<string, unknown>>;
  /** Shared by every chunk of ONE import. */
  ingestionRunId: string;
  /** PI-LDB D: the mapping the records were produced with (advisory; server-verified). */
  mapping?: ImportMappingDescription;
  /**
   * Owner UAT 3: the original file name and this file's batch reference. Sent beside the records, never inside
   * one; the server re-sanitizes it and records it only in the tenant's own import event and provenance.
   */
  importFile?: ImportFileReference;
  chunkSize?: number;
  onProgress?: (progress: SubmitProgress) => void;
  signal?: AbortSignal;
  /** Injected for tests; defaults to the authenticated browser fetch. */
  post?: (
    companyId: string,
    body: { records: ReadonlyArray<Record<string, unknown>>; ingestionRunId: string; mapping?: ImportMappingDescription; importFile?: ImportFileReference },
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

export interface SubmitResult {
  outcomes: ImportOutcome[];
  succeeded: number;
  failed: number;
  recordsSent: number;
  /**
   * Set when a chunk was REFUSED as a whole (a 4xx: the gate, a malformed
   * batch). A refusal happens before anything is written, so its records were
   * not imported. A lost or 5xx chunk is NOT a refusal: see `unknownCount`.
   */
  transportError: string | null;
  /**
   * Records whose outcome is not known: their chunk was sent but the answer was
   * lost (network failure, a 5xx, or the operator stopped the import while it
   * was in flight), or the server returned fewer outcomes than records. They
   * may or may not have landed. Each has an outcome with `outcomeUnknown: true`
   * at its position. Retrying them is safe: the CSV external id is
   * deterministic, so a row that did land is updated, never imported twice.
   */
  unknownCount: number;
  /** True when the operator aborted; partial results are still returned. */
  aborted: boolean;
  /**
   * CSV GA (B-2): a chunk answered 401 (incl. IDEMPOTENCY_PRINCIPAL_REQUIRED). The session could not be
   * authenticated, so NOTHING ran for that chunk: it is neither failed nor refused nor unknown. The run stops
   * there; records from that chunk on have no outcome, and resending them with the SAME run id (same records)
   * gives the server the same derived idempotency key.
   */
  authRequired: boolean;
  /**
   * G-1 (6): a chunk answered 409 IDEMPOTENCY_IN_PROGRESS - the server is STILL running those rows. Their outcome is
   * unknown and a retry right now could race that run, so the wizard holds Retry for a while. Optional for callers
   * that build a result by hand.
   */
  inProgress?: boolean;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Submits every chunk in order, accumulating per-record outcomes.
 *
 * A chunk-level failure STOPS the run and returns what already landed. It does
 * not roll back: the records in earlier chunks are durable and pretending
 * otherwise would be a lie about the state of the database. The caller reports
 * what succeeded and offers a retry for the rest.
 */
/** What the browser says about the mapping it applied. Advisory only. */
export interface ImportMappingDescription {
  schemaFingerprint: string;
  profileId: string | null;
  fields: ReadonlyArray<{ sourceField: string; target: string; method: string }>;
  /**
   * Owner Q3 (2026-12-06): the uploader's "this column is not an opt-out" confirmations for columns caught ONLY by
   * the yes/no value detector. Recorded by the server with the import (csv.ts, telemetry metadata); never a parser input.
   * Server limits: at most 50 entries, each { column } with a non-blank column of at most 200 characters.
   */
  notOptOutConfirmations?: ReadonlyArray<{ column: string }>;
}

export async function submitChunks(args: SubmitArgs): Promise<SubmitResult> {
  const chunkSize = Math.max(1, Math.min(args.chunkSize ?? MAX_BATCH_SIZE, MAX_BATCH_SIZE));
  const batches = chunk(args.records, chunkSize);
  const post = args.post ?? defaultPost;

  const outcomes: ImportOutcome[] = [];
  let succeeded = 0;
  let failed = 0;
  let recordsSent = 0;
  let transportError: string | null = null;
  let unknownCount = 0;
  let aborted = false;
  let authRequired = false;
  let inProgress = false;

  /** Marks every record of an in-flight chunk as "outcome unknown". */
  const markUnknown = (count: number) => {
    for (let k = 0; k < count; k += 1) outcomes.push(unknownOutcome());
    unknownCount += count;
  };

  const report = (chunksDone: number) =>
    args.onProgress?.({
      chunksTotal: batches.length,
      chunksDone,
      recordsTotal: args.records.length,
      recordsSent,
      succeeded,
      failed,
    });

  report(0);

  for (let i = 0; i < batches.length; i += 1) {
    if (args.signal?.aborted) {
      aborted = true;
      break;
    }

    const batch = batches[i];
    let response: { ok: boolean; status: number; json: unknown };
    try {
      response = await post(
        args.companyId,
        {
          records: batch,
          ingestionRunId: args.ingestionRunId,
          ...(args.mapping ? { mapping: args.mapping } : {}),
          ...(args.importFile && (args.importFile.fileName !== null || args.importFile.batchRef !== null)
            ? { importFile: args.importFile }
            : {}),
        },
        args.signal,
      );
    } catch {
      // The request LEFT: whether the server ingested it is unknown. Never
      // "refused", never "not sent" - including when the operator stopped the
      // import while this chunk was in flight.
      markUnknown(batch.length);
      recordsSent += batch.length;
      if (args.signal?.aborted) aborted = true;
      break;
    }

    const body = (response.json ?? {}) as {
      error?: string;
      code?: string;
      outcomes?: unknown;
      succeeded?: unknown;
      failed?: unknown;
    };

    // CSV GA (B-2): the same chunk is still running server-side under the idempotency key. Whether it lands
    // is unknown - never a refusal, and never re-sent automatically.
    if (response.status === 409 && body.code === 'IDEMPOTENCY_IN_PROGRESS') {
      inProgress = true;
      markUnknown(batch.length);
      recordsSent += batch.length;
      break;
    }

    // CSV GA (B-2): not signed in (any 401). Nothing ran; the wizard asks for sign-in and resumes.
    if (response.status === 401) {
      authRequired = true;
      break;
    }

    if (!response.ok && response.status >= 500) {
      // A 5xx can come from anywhere after the batch was accepted (a timeout
      // in front of a slow batch, a crash part-way). Unknown, not refused.
      markUnknown(batch.length);
      recordsSent += batch.length;
      break;
    }

    if (!response.ok) {
      // The gate's own answer is passed through verbatim so the UI can tell
      // "not enabled for this company" apart from a genuine failure.
      transportError = body.code
        ? `${body.error ?? 'the import was refused'} (${body.code})`
        : body.error ?? `the import was refused (HTTP ${response.status})`;
      break;
    }

    const chunkOutcomes = Array.isArray(body.outcomes)
      ? (body.outcomes as ImportOutcome[]).slice(0, batch.length)
      : [];
    outcomes.push(...chunkOutcomes);
    // Outcome i describes record i ONLY if every chunk contributes exactly
    // batch.length outcomes. A short answer is padded with "unknown" so later
    // positions never shift onto the wrong record; a long one was truncated.
    if (chunkOutcomes.length < batch.length) markUnknown(batch.length - chunkOutcomes.length);
    succeeded += typeof body.succeeded === 'number' ? body.succeeded : 0;
    failed += typeof body.failed === 'number' ? body.failed : 0;
    recordsSent += batch.length;
    report(i + 1);
  }

  return { outcomes, succeeded, failed, recordsSent, transportError, unknownCount, aborted, authRequired, inProgress };
}

/** A client-made outcome for a record whose result was lost. Never from the server. */
export function unknownOutcome(): ImportOutcome {
  return { externalId: null, ok: false, outcomeUnknown: true };
}

/**
 * The real transport. Kept out of the loop above so the whole submitter is
 * testable with no network and no Supabase session.
 */
async function defaultPost(
  companyId: string,
  body: { records: ReadonlyArray<Record<string, unknown>>; ingestionRunId: string; mapping?: ImportMappingDescription; importFile?: ImportFileReference },
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const { apiFetch } = await import('@/lib/apiFetch');
  const res = await apiFetch(
    `/api/lead-ingestion/csv?company_id=${encodeURIComponent(companyId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    },
  );
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

/**
 * Rebuilds a batch for a retry from the ORIGINAL records plus the outcomes.
 *
 * ─── WHY BY POSITION AND NOT BY EXTERNAL ID ───────────────────────────────
 * `externalId` is the obvious key, and it is the wrong one here: it is a
 * digest computed by `csvExternalId` on the SERVER, so the browser cannot
 * derive it for a record it holds, and a record whose row carried no reference
 * has a null id and would silently never be retried.
 *
 * The route returns exactly one outcome per submitted record, in order, and
 * chunks are submitted sequentially and appended in order — so outcome `i`
 * describes record `i`. Position is the key the client can actually compute
 * correctly. `recordsSent` bounds it: records beyond that were never sent, and
 * a chunk-level failure means they have no outcome at all, so they are
 * included in the retry too.
 *
 * Retry needs no re-upload because the records are still in memory, and it is
 * safe because `csvExternalId` is deterministic — re-submitting a row that did
 * land is an idempotent repeat, not a duplicate.
 */
/**
 * Rejections a retry cannot change: the row itself is wrong (it failed
 * validation or could not be interpreted), or its evidence contradicts the
 * person it would attach to. Re-sending them would fail identically, so they
 * are left out of the retry set and the tenant fixes the file instead.
 */
export const PERMANENT_REJECTIONS: ReadonlySet<string> = new Set([
  'validation_failed',
  'normalization_failed',
  'identity_conflict',
]);

/** True when retrying this record could change its outcome. */
function isRetryable(outcome: ImportOutcome | undefined): boolean {
  // No outcome => never submitted (an earlier chunk failed, or the operator
  // aborted). Those are exactly as much "not yet imported" as a rejection.
  if (!outcome) return true;
  if (outcome.outcomeUnknown === true) return true;
  if (outcome.ok !== true) return !PERMANENT_REJECTIONS.has(outcome.rejection ?? '');
  return false;
}

/** The POSITIONS (indexes into `records`) a retry should send. */
export function retryPositions(
  recordCount: number,
  outcomes: readonly ImportOutcome[],
): number[] {
  const positions: number[] = [];
  for (let i = 0; i < recordCount; i += 1) {
    const outcome = outcomes[i];
    if (isRetryable(outcome)) {
      positions.push(i);
      continue;
    }
    if (outcome && outcome.ok === true && outcome.leadProjection && needsAttention(outcome.leadProjection)) {
      positions.push(i);
    }
  }
  return positions;
}

/**
 * Merges a retry's outcomes into the ORIGINAL results by position. A retried
 * record's new outcome replaces its old one; every other record - and a
 * retried record the retry never reached - keeps what it had. The original
 * results are never replaced wholesale.
 */
export function mergeRetryOutcomes(
  previous: readonly ImportOutcome[],
  positions: readonly number[],
  retried: readonly ImportOutcome[],
): ImportOutcome[] {
  const merged = [...previous];
  positions.forEach((position, k) => {
    const outcome = retried[k];
    if (outcome !== undefined) merged[position] = outcome;
  });
  return merged;
}

export function recordsForRetry(
  records: ReadonlyArray<Record<string, unknown>>,
  outcomes: readonly ImportOutcome[],
): Array<Record<string, unknown>> {
  const retry: Array<Record<string, unknown>> = [];
  for (let i = 0; i < records.length; i += 1) {
    const outcome = outcomes[i];
    if (isRetryable(outcome)) {
      retry.push(records[i]);
      continue;
    }
    if (!outcome || outcome.ok !== true) continue;
    // PI-LDB P0. A record that ingested but did not reach the Lead Database
    // has `ok: true`, so it used to be excluded from the retry batch — while
    // the results screen told the operator "retrying those rows is safe and
    // will list them". The advice was unactionable: with `failed === 0` no
    // Retry button was rendered at all. Re-submitting is idempotent on
    // `csvExternalId`, and the projection upsert is keyed on
    // (company_id, dedupe_key), so a row that did land is updated, not doubled.
    if (outcome.leadProjection && needsAttention(outcome.leadProjection)) retry.push(records[i]);
  }
  return retry;
}
