/**
 * CSV GA §12 — CSV import history and batch provenance, built ONLY on existing canonical structures. No migration.
 *
 * ─── WHERE EACH FACT ALREADY LIVES ────────────────────────────────────────
 *   telemetry_events  (append-only, LIFETIME retention, unique (organization_id, event_type, dedup_key))
 *       one `lead.ingestion_batch` event per admitted CHUNK, written by the CSV route: organization_id (verified
 *       tenant), actor_id (verified importer), entity_id = the attempt's ingestionRunId, occurred_at, counts, and —
 *       from Agent A's `importFile` contract (lib/prospects/import/importFileReference.ts) — `importFileName`
 *       (sanitised) and `importBatchRef` (`imp_<24 hex>`, minted once per chosen FILE, so a retry of the same file,
 *       which gets a new run id by design, keeps it). `csvBatchHistoryMetadata` adds the outcome breakdown.
 *   source_records.ingestion_run_id            the run that FIRST observed each source record (insert-only column).
 *   prospect_source_contributions.ingestion_run_id + contribution_role (+ source_metadata.importFileName/BatchRef)
 *       append-only lead-level provenance; ONE `originating` row per lead is a database invariant
 *       (uq_psc_one_originating_per_lead), so the original CSV attribution survives any later enrichment.
 *
 * ─── ONE HISTORY ENTRY PER FILE, COUNTS FROM ITS LATEST ATTEMPT ───────────
 * Entries are keyed by importBatchRef (else, for imports recorded before it existed, by run id). A file retried by
 * the operator has several attempts (run ids); summing them would count the same rows twice, so the counts are the
 * LATEST attempt's and `attempts` says how many there were.
 *
 * ─── KNOWN LIMITS (no migration taken; see C-migration-needed.md) ────────
 * - A person re-imported in a LATER batch converges on the existing source record and contribution (idempotency by
 *   design) and neither table records that later run, so "the records of a batch" are those it first brought in or
 *   first attributed; re-matched ones are counted (`matched`), not listed.
 * - The client does not report how many chunks an attempt had, so a chunk whose telemetry write failed (telemetry is
 *   fail-soft) or that was never sent cannot be detected here; counts are "as recorded".
 *
 * ─── READ FAILURE IS NEVER "NO HISTORY" ───────────────────────────────────
 * Unlike queryTelemetryEvents (fail-soft, answers [] on any error — right for dashboards, wrong here), every read
 * in this module throws CsvImportHistoryError on an error or a non-array body, and the route answers 503.
 *
 * Every query filters organization_id = the VERIFIED tenant. Nothing here takes a tenant from a request body.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { tallyProspectOutcomes, type ProspectOutcomeLike } from '../../../lib/prospects/prospectOutcomeTally';
import { isImportBatchRef, sanitizeImportFileName } from '../../../lib/prospects/import/importFileReference';

export const CSV_BATCH_EVENT = 'lead.ingestion_batch';
/** Events scanned per history request. One attempt of N chunks is N events. */
export const MAX_HISTORY_EVENTS = 2_000;
export const DEFAULT_HISTORY_BATCHES = 50;
export const MAX_BATCH_RECORDS = 1_000;
const MAX_RUNS_PER_BATCH = 50;

export class CsvImportHistoryError extends Error {
  constructor(message: string, readonly kind: 'read_failed' | 'invalid_argument') {
    super(message);
    this.name = 'CsvImportHistoryError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Run ids are client-minted (ImportWizard newRunId); bounded and conservative. */
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/* ── writing: what the CSV route adds to its existing batch event ─────────── */

interface OutcomeForHistory extends ProspectOutcomeLike {
  duplicatesParked?: number;
  suppressionsRecorded?: number;
  suppressionsPreserved?: number;
}

const positive = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The outcome breakdown the CSV route adds to its existing `lead.ingestion_batch` event, from the canonical
 * prospect tally (lib/prospects/prospectOutcomeTally.ts — the same one the wizard's results use). COUNTS only.
 */
export function csvBatchHistoryMetadata(
  outcomesIn: readonly OutcomeForHistory[] | null | undefined,
): Record<string, number> {
  // Telemetry must never fail an admitted import: a missing outcomes array summarises as nothing.
  const outcomes = Array.isArray(outcomesIn) ? outcomesIn : [];
  const tally = tallyProspectOutcomes(outcomes);
  let duplicatesParked = 0;
  let suppressionsRecorded = 0;
  let suppressionsPreserved = 0;
  let recordsWithSuppression = 0;
  for (const o of outcomes) {
    duplicatesParked += positive(o?.duplicatesParked);
    const rec = positive(o?.suppressionsRecorded);
    const pre = positive(o?.suppressionsPreserved);
    suppressionsRecorded += rec;
    suppressionsPreserved += pre;
    if (rec + pre > 0) recordsWithSuppression += 1;
  }
  return {
    created: tally.newProspects,
    matched: tally.updated + tally.unchanged,
    withoutProspect: tally.withoutProspect,
    rejected: tally.rejected,
    duplicatesParked,
    recordsWithSuppression,
    suppressionsRecorded,
    suppressionsPreserved,
  };
}

/* ── reading: the history list ────────────────────────────────────────────── */

export type CsvImportStatus = 'completed' | 'completed_with_rejections' | 'failed';

export interface CsvImportHistoryEntry {
  /**
   * The file's batch reference (`imp_…`), or the run id for an import recorded before batch references existed;
   * null for a legacy event recorded with no run id (its records cannot be looked up).
   */
  batchRef: string | null;
  /** Sanitised original file name, or null when the import predates file-name capture. */
  fileName: string | null;
  companyId: string;
  importedBy: { userId: string | null; name: string | null; email: string | null };
  /** First chunk recorded for this file. */
  importedAt: string;
  lastRecordedAt: string;
  /** Operator attempts (run ids) recorded for this file. Counts below are the LATEST attempt's. */
  attempts: number;
  total: number;
  succeeded: number;
  failed: number;
  /** Null for events recorded before the breakdown existed: unknown is not zero. */
  created: number | null;
  matched: number | null;
  rejected: number | null;
  duplicatesParked: number | null;
  recordsWithSuppression: number | null;
  status: CsvImportStatus;
}

export interface CsvImportHistoryPage {
  entries: CsvImportHistoryEntry[];
  /** More events existed than one page scans; the oldest entries may be partial. */
  truncated: boolean;
  /** User names could not be read; ids are still present. */
  actorNamesUnavailable: boolean;
}

interface EventRow {
  actor_id: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown> | null;
  occurred_at: string;
  dedup_key: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function requireTenant(organizationId: string) {
  if (!UUID.test(organizationId ?? '')) throw new CsvImportHistoryError('organizationId must be a uuid', 'invalid_argument');
}

function strictRows<T>(res: { data: unknown; error: { message?: string } | null }, what: string): T[] {
  // A null error is not an answer: only an array body is.
  if (res.error || !Array.isArray(res.data)) {
    throw new CsvImportHistoryError(`${what} read failed: ${res.error?.message ?? 'no rows array returned'}`, 'read_failed');
  }
  return res.data as T[];
}

async function readCsvBatchEvents(organizationId: string, extra?: { column: string; value: string }): Promise<EventRow[]> {
  let q = ownedDbTable('telemetry_events')
    .select('actor_id, entity_id, metadata, occurred_at, dedup_key')
    .eq('organization_id', organizationId)
    .eq('event_type', CSV_BATCH_EVENT)
    .eq('metadata->>source', 'csv');
  if (extra) q = q.eq(extra.column, extra.value);
  const res = await q.order('occurred_at', { ascending: false }).limit(MAX_HISTORY_EVENTS);
  return strictRows<EventRow>(res as never, 'import history');
}

interface AttemptAcc {
  runKey: string;
  firstAt: string;
  lastAt: string;
  actor: string | null;
  total: number; succeeded: number; failed: number;
  created: number; matched: number; rejected: number; duplicatesParked: number; recordsWithSuppression: number;
  breakdownComplete: boolean;
}

export async function listCsvImportHistory(args: { organizationId: string; limit?: number }): Promise<CsvImportHistoryPage> {
  requireTenant(args.organizationId);
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? DEFAULT_HISTORY_BATCHES)), 200);
  const rows = await readCsvBatchEvents(args.organizationId);

  // file key -> { fileName, attempts by run key }
  const files = new Map<string, { fileName: string | null; attempts: Map<string, AttemptAcc> }>();
  rows.forEach((row, i) => {
    const m = row.metadata ?? {};
    if (m.source !== 'csv') return; // defence in depth: the query already filtered on source
    const batchRef = isImportBatchRef(m.importBatchRef) ? m.importBatchRef : null;
    const runKey = row.entity_id ?? `legacy:${row.dedup_key ?? i}`;
    const fileKey = batchRef ?? runKey;
    let file = files.get(fileKey);
    if (!file) { file = { fileName: null, attempts: new Map() }; files.set(fileKey, file); }
    if (!file.fileName) file.fileName = sanitizeImportFileName(m.importFileName);
    let a = file.attempts.get(runKey);
    if (!a) {
      a = {
        runKey, firstAt: row.occurred_at, lastAt: row.occurred_at, actor: row.actor_id,
        total: 0, succeeded: 0, failed: 0, created: 0, matched: 0, rejected: 0, duplicatesParked: 0,
        recordsWithSuppression: 0, breakdownComplete: true,
      };
      file.attempts.set(runKey, a);
    }
    if (row.occurred_at < a.firstAt) a.firstAt = row.occurred_at;
    if (row.occurred_at > a.lastAt) a.lastAt = row.occurred_at;
    if (!a.actor && row.actor_id) a.actor = row.actor_id;
    a.total += num(m.total) ?? 0;
    a.succeeded += num(m.succeeded) ?? 0;
    a.failed += num(m.failed) ?? 0;
    if (num(m.created) === null) a.breakdownComplete = false;
    a.created += num(m.created) ?? 0;
    a.matched += num(m.matched) ?? 0;
    a.rejected += num(m.rejected) ?? 0;
    a.duplicatesParked += num(m.duplicatesParked) ?? 0;
    a.recordsWithSuppression += num(m.recordsWithSuppression) ?? 0;
  });

  const entries: CsvImportHistoryEntry[] = [...files.entries()].map(([fileKey, file]) => {
    const attempts = [...file.attempts.values()];
    const latest = attempts.reduce((x, y) => (y.lastAt > x.lastAt ? y : x));
    const firstAt = attempts.reduce((x, y) => (y.firstAt < x ? y.firstAt : x), latest.firstAt);
    const known = latest.breakdownComplete;
    return {
      batchRef: fileKey.startsWith('legacy:') ? null : fileKey,
      fileName: file.fileName,
      companyId: args.organizationId,
      importedBy: { userId: latest.actor, name: null, email: null },
      importedAt: firstAt,
      lastRecordedAt: latest.lastAt,
      attempts: attempts.length,
      total: latest.total,
      succeeded: latest.succeeded,
      failed: latest.failed,
      created: known ? latest.created : null,
      matched: known ? latest.matched : null,
      rejected: known ? latest.rejected : null,
      duplicatesParked: known ? latest.duplicatesParked : null,
      recordsWithSuppression: known ? latest.recordsWithSuppression : null,
      status: latest.total > 0 && latest.succeeded === 0 ? 'failed'
        : latest.failed > 0 ? 'completed_with_rejections' : 'completed',
    };
  });
  entries.sort((a, b) => (a.importedAt < b.importedAt ? 1 : a.importedAt > b.importedAt ? -1 : 0));
  const page = entries.slice(0, limit);

  // Importer names: the tenant's own members. A failure here does not fail the history; it is REPORTED.
  let actorNamesUnavailable = false;
  const actorIds = [...new Set(page.map((e) => e.importedBy.userId).filter((v): v is string => !!v && UUID.test(v)))];
  if (actorIds.length > 0) {
    const users = await ownedDbTable('users').select('id, name, email').in('id', actorIds);
    if (users.error || !Array.isArray(users.data)) {
      actorNamesUnavailable = true;
    } else {
      const byId = new Map((users.data as Array<{ id: string; name: string | null; email: string | null }>).map((u) => [u.id, u]));
      for (const e of page) {
        const u = e.importedBy.userId ? byId.get(e.importedBy.userId) : undefined;
        if (u) e.importedBy = { userId: u.id, name: u.name ?? null, email: u.email ?? null };
      }
    }
  }

  return { entries: page, truncated: rows.length >= MAX_HISTORY_EVENTS, actorNamesUnavailable };
}

/* ── reading: the Prospect Intelligence records of one batch ──────────────── */

export interface CsvBatchRecords {
  batchRef: string;
  /** The attempts (run ids) of this file, as recorded for THIS tenant. */
  runIds: string[];
  /** Source records this batch FIRST observed (source_records.ingestion_run_id). */
  sourceRecords: Array<{ sourceRecordId: string; entityType: string; personId: string | null; accountId: string | null }>;
  /** Prospects this batch attributed (prospect_source_contributions.ingestion_run_id), with the role it had. */
  prospects: Array<{ prospectId: string; role: 'originating' | 'contributing' }>;
  truncated: boolean;
}

/**
 * `batchRef` is a file batch reference (`imp_…`) or, for an import recorded before those existed, its run id.
 * A file reference is resolved to run ids through THIS tenant's own events only, so another tenant's reference
 * (guessed or leaked) resolves to nothing here.
 */
export async function getCsvBatchRecords(args: { organizationId: string; batchRef: string }): Promise<CsvBatchRecords> {
  requireTenant(args.organizationId);
  const ref = args.batchRef;
  if (typeof ref !== 'string' || !(isImportBatchRef(ref) || RUN_ID.test(ref))) {
    throw new CsvImportHistoryError('batchRef is not a valid import reference', 'invalid_argument');
  }

  let runIds: string[];
  if (isImportBatchRef(ref)) {
    const events = await readCsvBatchEvents(args.organizationId, { column: 'metadata->>importBatchRef', value: ref });
    runIds = [...new Set(events.map((e) => e.entity_id).filter((v): v is string => typeof v === 'string' && RUN_ID.test(v)))]
      .slice(0, MAX_RUNS_PER_BATCH);
  } else {
    runIds = [ref];
  }
  if (runIds.length === 0) return { batchRef: ref, runIds: [], sourceRecords: [], prospects: [], truncated: false };

  const [src, psc] = await Promise.all([
    ownedDbTable('source_records')
      .select('id, source_entity_type, person_id, account_id')
      .eq('organization_id', args.organizationId)
      .eq('provider', 'csv')
      .in('ingestion_run_id', runIds)
      .limit(MAX_BATCH_RECORDS + 1),
    ownedDbTable('prospect_source_contributions')
      .select('canonical_lead_id, contribution_role')
      .eq('organization_id', args.organizationId)
      .eq('source_category', 'csv')
      .in('ingestion_run_id', runIds)
      .limit(MAX_BATCH_RECORDS + 1),
  ]);
  const srcRows = strictRows<{ id: string; source_entity_type: string; person_id: string | null; account_id: string | null }>(src as never, 'batch records');
  const pscRows = strictRows<{ canonical_lead_id: string; contribution_role: string }>(psc as never, 'batch records');
  return {
    batchRef: ref,
    runIds,
    sourceRecords: srcRows.slice(0, MAX_BATCH_RECORDS).map((r) => ({
      sourceRecordId: r.id, entityType: r.source_entity_type, personId: r.person_id ?? null, accountId: r.account_id ?? null,
    })),
    prospects: pscRows.slice(0, MAX_BATCH_RECORDS).map((r) => ({
      prospectId: r.canonical_lead_id,
      role: r.contribution_role === 'originating' ? 'originating' : 'contributing',
    })),
    truncated: srcRows.length > MAX_BATCH_RECORDS || pscRows.length > MAX_BATCH_RECORDS,
  };
}
