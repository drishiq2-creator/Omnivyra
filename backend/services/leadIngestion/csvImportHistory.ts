/**
 * CSV GA §12 — CSV import history and batch provenance, built ONLY on existing canonical structures. No migration.
 *
 * ─── WHERE EACH FACT ALREADY LIVES ────────────────────────────────────────
 *   telemetry_events  (append-only, LIFETIME retention, unique (organization_id, event_type, dedup_key))
 *       one `lead.ingestion_batch` event per admitted CHUNK of an import, written by the CSV route:
 *       organization_id (verified tenant), actor_id (verified importer), entity_id = the import's ingestionRunId
 *       (the batch reference shared by every chunk), occurred_at, and counts in metadata. This module adds, through
 *       `csvBatchHistoryMetadata`, the original file name (sanitised) and the outcome breakdown to that SAME event.
 *   source_records.ingestion_run_id            the run that FIRST observed each source record (insert-only column).
 *   prospect_source_contributions.ingestion_run_id + contribution_role
 *       append-only lead-level provenance; ONE `originating` row per lead is a database invariant
 *       (uq_psc_one_originating_per_lead), so the original CSV attribution survives any later enrichment.
 *
 * ─── KNOWN LIMIT (no migration taken; see C-migration-needed.md) ─────────
 * A person re-imported in a LATER batch with the same CSV identity converges on the existing source record and
 * contribution (idempotency by design), and neither table records that later run. So "the records of a batch" here
 * means the records that batch first brought in or first attributed; re-matched records are counted in the batch
 * summary (`matched`) but cannot be listed per batch without a per-observation run link.
 *
 * ─── READ FAILURE IS NEVER "NO HISTORY" ───────────────────────────────────
 * Unlike queryTelemetryEvents (fail-soft, answers [] on any error — right for dashboards, wrong here), every read
 * in this module throws CsvImportHistoryError on an error or a non-array body, and the route answers 503.
 *
 * Every query filters organization_id = the VERIFIED tenant. Nothing here takes a tenant from a request body.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { tallyProspectOutcomes, type ProspectOutcomeLike } from '../../../lib/prospects/prospectOutcomeTally';

export const CSV_BATCH_EVENT = 'lead.ingestion_batch';
export const MAX_FILE_NAME_CHARS = 180;
/** Events scanned per history request. A batch of N chunks is N events. */
export const MAX_HISTORY_EVENTS = 2_000;
export const DEFAULT_HISTORY_BATCHES = 50;
export const MAX_BATCH_RECORDS = 1_000;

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

/**
 * The original file name, made safe to store and display: the last path segment only (a browser may send a full
 * path), Unicode-normalised, control and bidirectional-override characters removed (a name that renders
 * "evil‮fdp.csv" as "evilvsc.pdf" misleads an auditor), whitespace collapsed, length-bounded. Null when
 * nothing usable remains. Only ever stored on the importing tenant's own event.
 */
export function sanitiseImportFileName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lastSegment = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = lastSegment
    .normalize('NFC')
    // C0/C1 controls, DEL, and the bidi embedding/override/isolate marks.
    .replace(/[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_FILE_NAME_CHARS ? `${cleaned.slice(0, MAX_FILE_NAME_CHARS - 1)}…` : cleaned;
}

export interface CsvImportContext {
  fileName: string | null;
  /** 0-based index of this chunk within the import, when the client reports it. */
  chunkIndex: number | null;
  /** How many chunks the import was split into, when the client reports it. */
  chunkCount: number | null;
}

const smallInt = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;

/**
 * `body.importContext` is DISPLAY metadata, never an ingestion input: a malformed or absent one yields nulls and
 * never refuses an import (the records are unaffected; history then shows the file name as unknown).
 */
export function parseCsvImportContext(raw: unknown): CsvImportContext {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const chunkCount = smallInt(o.chunkCount, 1, 10_000);
  const chunkIndex = smallInt(o.chunkIndex, 0, 9_999);
  return {
    fileName: sanitiseImportFileName(o.fileName),
    chunkCount,
    chunkIndex: chunkIndex !== null && (chunkCount === null || chunkIndex < chunkCount) ? chunkIndex : null,
  };
}

interface OutcomeForHistory extends ProspectOutcomeLike {
  duplicatesParked?: number;
  suppressionsRecorded?: number;
  suppressionsPreserved?: number;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The metadata the CSV route adds to its existing `lead.ingestion_batch` event. COUNTS and the sanitised file name
 * only — no record identity, no cell value (the event's existing rule).
 */
export function csvBatchHistoryMetadata(
  outcomesIn: readonly OutcomeForHistory[] | null | undefined,
  context: CsvImportContext,
): Record<string, unknown> {
  // Telemetry must never fail an admitted import: a missing outcomes array summarises as nothing.
  const outcomes = Array.isArray(outcomesIn) ? outcomesIn : [];
  const tally = tallyProspectOutcomes(outcomes);
  let duplicatesParked = 0;
  let suppressionsRecorded = 0;
  let suppressionsPreserved = 0;
  let recordsWithSuppression = 0;
  for (const o of outcomes) {
    duplicatesParked += count(o?.duplicatesParked);
    const rec = count(o?.suppressionsRecorded);
    const pre = count(o?.suppressionsPreserved);
    suppressionsRecorded += rec;
    suppressionsPreserved += pre;
    if (rec + pre > 0) recordsWithSuppression += 1;
  }
  return {
    ...(context.fileName ? { fileName: context.fileName } : {}),
    ...(context.chunkIndex !== null ? { chunkIndex: context.chunkIndex } : {}),
    ...(context.chunkCount !== null ? { chunkCount: context.chunkCount } : {}),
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

export type CsvImportStatus = 'completed' | 'completed_with_rejections' | 'failed' | 'incomplete';

export interface CsvImportHistoryEntry {
  /** The batch reference (ingestionRunId). Null only for a legacy event recorded without one. */
  batchRef: string | null;
  /** Sanitised original file name, or null when the import predates file-name capture. */
  fileName: string | null;
  companyId: string;
  importedBy: { userId: string | null; name: string | null; email: string | null };
  /** First chunk recorded. */
  importedAt: string;
  lastRecordedAt: string;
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
  chunksRecorded: number;
  chunksExpected: number | null;
}

export interface CsvImportHistoryPage {
  entries: CsvImportHistoryEntry[];
  /** More events existed than one page scans; the oldest entries may be partial. */
  truncated: boolean;
  /** User names could not be read; ids are still present. Never rendered as "unknown user" silently. */
  actorNamesUnavailable: boolean;
}

interface EventRow {
  actor_id: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown> | null;
  occurred_at: string;
  dedup_key: string | null;
}

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function requireTenant(organizationId: string) {
  if (!UUID.test(organizationId ?? '')) throw new CsvImportHistoryError('organizationId must be a uuid', 'invalid_argument');
}

export async function listCsvImportHistory(args: { organizationId: string; limit?: number }): Promise<CsvImportHistoryPage> {
  requireTenant(args.organizationId);
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? DEFAULT_HISTORY_BATCHES)), 200);

  const res = await ownedDbTable('telemetry_events')
    .select('actor_id, entity_id, metadata, occurred_at, dedup_key')
    .eq('organization_id', args.organizationId)
    .eq('event_type', CSV_BATCH_EVENT)
    .eq('metadata->>source', 'csv')
    .order('occurred_at', { ascending: false })
    .limit(MAX_HISTORY_EVENTS);
  // A null error is not an answer: only an array body is.
  if (res.error || !Array.isArray(res.data)) {
    throw new CsvImportHistoryError(`import history read failed: ${res.error?.message ?? 'no rows array returned'}`, 'read_failed');
  }
  const rows = res.data as unknown as EventRow[];

  type Acc = {
    entry: CsvImportHistoryEntry;
    chunkIndexes: Set<number>;
    breakdownComplete: boolean;
  };
  const groups = new Map<string, Acc>();
  rows.forEach((row, i) => {
    const m = row.metadata ?? {};
    // Defence in depth: the query already filtered on source.
    if (m.source !== 'csv') return;
    const key = row.entity_id ? `run:${row.entity_id}` : `legacy:${row.dedup_key ?? i}`;
    let acc = groups.get(key);
    if (!acc) {
      acc = {
        entry: {
          batchRef: row.entity_id, fileName: null, companyId: args.organizationId,
          importedBy: { userId: row.actor_id, name: null, email: null },
          importedAt: row.occurred_at, lastRecordedAt: row.occurred_at,
          total: 0, succeeded: 0, failed: 0,
          created: 0, matched: 0, rejected: 0, duplicatesParked: 0, recordsWithSuppression: 0,
          status: 'completed', chunksRecorded: 0, chunksExpected: null,
        },
        chunkIndexes: new Set<number>(),
        breakdownComplete: true,
      };
      groups.set(key, acc);
    }
    const e = acc.entry;
    e.chunksRecorded += 1;
    if (row.occurred_at < e.importedAt) e.importedAt = row.occurred_at;
    if (row.occurred_at > e.lastRecordedAt) e.lastRecordedAt = row.occurred_at;
    if (!e.fileName && typeof m.fileName === 'string') e.fileName = sanitiseImportFileName(m.fileName);
    if (!e.importedBy.userId && row.actor_id) e.importedBy.userId = row.actor_id;
    e.total += n(m.total) ?? 0;
    e.succeeded += n(m.succeeded) ?? 0;
    e.failed += n(m.failed) ?? 0;
    const created = n(m.created);
    if (created === null) acc.breakdownComplete = false;
    e.created = (e.created ?? 0) + (created ?? 0);
    e.matched = (e.matched ?? 0) + (n(m.matched) ?? 0);
    e.rejected = (e.rejected ?? 0) + (n(m.rejected) ?? 0);
    e.duplicatesParked = (e.duplicatesParked ?? 0) + (n(m.duplicatesParked) ?? 0);
    e.recordsWithSuppression = (e.recordsWithSuppression ?? 0) + (n(m.recordsWithSuppression) ?? 0);
    const expected = n(m.chunkCount);
    if (expected !== null) e.chunksExpected = Math.max(e.chunksExpected ?? 0, expected);
    const idx = n(m.chunkIndex);
    if (idx !== null) acc.chunkIndexes.add(idx);
  });

  const entries = [...groups.values()].map(({ entry, chunkIndexes, breakdownComplete }) => {
    if (!breakdownComplete) {
      // A chunk recorded before the breakdown existed: partial sums would understate, so say unknown.
      entry.created = null; entry.matched = null; entry.rejected = null;
      entry.duplicatesParked = null; entry.recordsWithSuppression = null;
    }
    const seenChunks = chunkIndexes.size > 0 ? chunkIndexes.size : entry.chunksRecorded;
    entry.status =
      entry.chunksExpected !== null && seenChunks < entry.chunksExpected ? 'incomplete'
        : entry.total > 0 && entry.succeeded === 0 ? 'failed'
          : entry.failed > 0 ? 'completed_with_rejections'
            : 'completed';
    return entry;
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
  /** Source records this batch FIRST observed (source_records.ingestion_run_id). */
  sourceRecords: Array<{ sourceRecordId: string; entityType: string; personId: string | null; accountId: string | null }>;
  /** Prospects this batch attributed (prospect_source_contributions.ingestion_run_id), with the role it had. */
  prospects: Array<{ prospectId: string; role: 'originating' | 'contributing' }>;
  truncated: boolean;
}

export async function getCsvBatchRecords(args: { organizationId: string; batchRef: string }): Promise<CsvBatchRecords> {
  requireTenant(args.organizationId);
  if (typeof args.batchRef !== 'string' || !RUN_ID.test(args.batchRef)) {
    throw new CsvImportHistoryError('batchRef is not a valid import reference', 'invalid_argument');
  }

  const [src, psc] = await Promise.all([
    ownedDbTable('source_records')
      .select('id, source_entity_type, person_id, account_id')
      .eq('organization_id', args.organizationId)
      .eq('provider', 'csv')
      .eq('ingestion_run_id', args.batchRef)
      .limit(MAX_BATCH_RECORDS + 1),
    ownedDbTable('prospect_source_contributions')
      .select('canonical_lead_id, contribution_role')
      .eq('organization_id', args.organizationId)
      .eq('source_category', 'csv')
      .eq('ingestion_run_id', args.batchRef)
      .limit(MAX_BATCH_RECORDS + 1),
  ]);
  for (const r of [src, psc]) {
    if (r.error || !Array.isArray(r.data)) {
      throw new CsvImportHistoryError(`batch records read failed: ${r.error?.message ?? 'no rows array returned'}`, 'read_failed');
    }
  }
  const srcRows = src.data as unknown as Array<{ id: string; source_entity_type: string; person_id: string | null; account_id: string | null }>;
  const pscRows = psc.data as unknown as Array<{ canonical_lead_id: string; contribution_role: string }>;
  return {
    batchRef: args.batchRef,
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
