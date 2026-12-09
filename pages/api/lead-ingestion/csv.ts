import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';
import { ingestLeadBatch, isLeadIngestionEnabled, MAX_BATCH_SIZE } from '../../../backend/services/leadIngestion/orchestrator';
import {
  resolveProspectImportGate,
  prospectImportClosedMessage,
  isProspectImportGateEvaluationFailure,
  resolveProspectImportAvailability,
} from '../../../backend/services/leadIngestion/prospectImportGate';
import { toPublicGateReason } from '../../../backend/services/leadIngestion/publicGateReason';
import { createHash } from 'crypto';
import { verifyImportMapping, parseNotOptOutConfirmations } from '../../../backend/services/leadMapping/importMappingProvenance';
import { requireCapability } from '../../../backend/security/requireCapability';
import { PROSPECT_INGEST } from '../../../shared/contracts/security';
import { trackEvent } from '../../../backend/services/telemetry/telemetryDispatcher';
import { withIdempotency } from '../../../backend/middleware/withIdempotency';
import { registerBuiltInLeadSources } from '../../../backend/services/leadIngestion';
import { CSV_SOURCE } from '../../../backend/services/leadIngestion/adapters/csvAdapter';
import { findUnsupportedOptOutKey, unsupportedOptOutKeyMessage } from '../../../backend/services/leadIngestion/adapters/manualAdapter';
import { csvBatchHistoryMetadata } from '../../../backend/services/leadIngestion/csvImportHistory';
import { parseImportFileReference } from '../../../lib/prospects/import/importFileReference';

/**
 * PI-P1-W02 — the callable entry point for the CSV / spreadsheet adapter.
 *
 *   POST /api/lead-ingestion/csv?company_id=<uuid>
 *   body: { records: CsvLeadInput[], ingestionRunId?: string, importFile?: { fileName?, batchRef? } }
 *   →  { source, total, succeeded, failed, outcomes[] }
 *
 *   GET  /api/lead-ingestion/csv?company_id=<uuid>      (read-only availability status)
 *   →  200 { allowed, reason, message }   message = prospectImportClosedMessage(reason) when closed, else null
 *   →  503 { code: 'IMPORT_STATUS_UNAVAILABLE' }  a flag could not be READ - unknown, never "not enabled"
 *   →  404 LEAD_INGESTION_DISABLED                 the global switch is off, exactly as POST
 *   Same kill switch, uuid check, membership and PROSPECT_INGEST capability as POST, in the same order, so a
 *   caller who may not import learns nothing about the company. It writes no import data and no telemetry.
 *
 * ─── NO FILE EVER REACHES THIS ROUTE ──────────────────────────────────────
 * By the approved W02 design the client parses the CSV/XLSX and posts the rows
 * as the SAME `records[]` array the manual and CRM routes already accept. This
 * route takes structured records, never a file or a blob: there is no
 * multipart handler, no parser, no upload and no storage anywhere in this path.
 * Mapping a spreadsheet's own headers onto the record vocabulary is the
 * client's job, which is exactly what keeps arbitrary columns out of the
 * canonical model — a column the contract does not name is never submitted, so
 * it can never become a database field.
 *
 * ─── WHY THIS IS A SEPARATE FILE ──────────────────────────────────────────
 * The same reasoning the CRM route records: a third source could have been
 * reached by adding a source selector to a live write path, but those edits
 * would be to routes that are already released and deployed. This duplication
 * is the deliberate price of leaving both untouched. If the three are ever
 * unified, that is a change to ALL THREE and deserves its own review.
 *
 * ─── THE TENANT IS NEVER TAKEN FROM THE BODY ──────────────────────────────
 * `company_id` is read from the QUERY STRING, checked for shape, and verified
 * by `enforceCompanyAccess`, which requires an active `user_company_roles`
 * membership. A body carrying `organizationId` / `company_id` is REFUSED rather
 * than ignored. The orchestrator then refuses any record whose adapter output
 * names a different tenant — a second, independent check.
 */

/** Registration is explicit and idempotent — never a side effect of import order. */
registerBuiltInLeadSources();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Body keys that would attempt to make the request body the tenant authority. */
const TENANT_OVERRIDE_KEYS = ['organizationId', 'organization_id', 'companyId', 'company_id'];

/**
 * A tenant id is a uuid, and that is checked HERE rather than left to the
 * membership lookup — a malformed value would otherwise reach Postgres, raise
 * `22P02`, and be classified as `NOT_A_MEMBER`, answering 403 "access denied"
 * for what is actually a malformed request.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Telemetry under-count fix. Every chunk of one import shares `ingestionRunId` (submitChunks.ts), and the store
 * inserts with ON CONFLICT DO NOTHING on (organization_id, event_type, dedup_key) - so a key of the run id alone kept
 * chunk 1 and silently discarded chunks 2..N. The key is now the run id plus a digest of THIS chunk's records:
 *   - distinct chunks of one run carry different records -> different keys -> every chunk is counted;
 *   - a re-sent identical chunk (same run, same records: a transport retry) -> the same key -> counted once.
 * The body carries no chunk sequence number, so content is the only stable per-chunk identity the server has.
 * G review item 6 - ACCEPTED LIMIT: two chunks of one run with byte-identical records (after key ordering) share a
 * key, so telemetry under-counts such exact-duplicate chunks by one event each. No cheap position key exists: the
 * route never learns a chunk's offset (submitChunks.ts sends records, ingestionRunId and mapping only), and a
 * position key would also stop a transport retry of the same chunk from deduplicating. Telemetry only; ingestion
 * is unaffected (every record is still ingested and reported per record).
 * Only a digest reaches telemetry - never a record value. Key order inside a record does not change the digest.
 */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
function csvBatchDedupKey(ingestionRunId: string, records: ReadonlyArray<Record<string, unknown>>): string {
  const digest = createHash('sha256').update(stableStringify(records)).digest('hex').slice(0, 32);
  return `lead.ingestion_batch:${ingestionRunId}:${digest}`;
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Feature gate: before authentication, so a disabled route costs no membership
  // lookup and tells an unauthorised caller nothing about tenancy. Same flag and
  // same code as the manual and CRM routes — one gate, not one per transport.
  if (!isLeadIngestionEnabled()) {
    return res.status(404).json({
      error: 'Lead ingestion is not enabled.',
      code: 'LEAD_INGESTION_DISABLED',
    });
  }

  const companyId = typeof req.query.company_id === 'string' ? req.query.company_id : null;
  if (!companyId) return res.status(400).json({ error: 'company_id is required' });
  if (!UUID.test(companyId)) return res.status(400).json({ error: 'company_id must be a uuid' });

  // Membership-verified. Writes its own 400/401/403 and returns null on failure,
  // so an authorization failure never reaches the adapter.
  const access = await enforceCompanyAccess({ req, res, companyId });
  if (!access) return;

  // Membership says WHICH tenant; the capability says WHETHER this principal may
  // write to that tenant's identity spine. Same capability as the other two
  // routes — one authority over one spine, not one per transport. Bound to the
  // VERIFIED companyId; requireCapability writes its own 401/403 and audits both.
  const guard = await requireCapability(req, res, {
    capability: PROSPECT_INGEST,
    organizationId: companyId,
    reason: req.method === 'GET'
      ? 'csv/spreadsheet prospect import availability status (read-only)'
      : 'csv/spreadsheet lead ingestion into the prospect identity spine',
  });
  if (guard.ok !== true) return;

  // ── TENANT GATE ─────────────────────────────────────────────────────────
  // AFTER authorization, deliberately. Checking a tenant's flag before
  // membership would let an unauthenticated caller probe which organisations
  // have ingestion enabled; only a verified admin of THIS tenant learns its
  // state. The global kill switch above stays first because it is free and
  // leaks nothing.
  //
  // Round 30B (owner decision 6): the SAME per-company gate as the wizard's
  // mapping routes (prospectImportGate.ts: the lead-ingestion gate + PI-LDB
  // schema applied + this tenant's own `prospect_import` flag), so a direct
  // API call cannot import for a company the wizard is closed for. Fails
  // closed: no flag row, a disabled flag, an unreadable flag or any lookup
  // error refuses. The response keeps THIS route's existing contract: a closed
  // lead-ingestion gate still answers LEAD_INGESTION_DISABLED (the mapping
  // routes fold that case into PROSPECT_IMPORT_DISABLED; this route does not,
  // so existing callers see no change), and a closed import gate answers
  // PROSPECT_IMPORT_DISABLED with the same body shape as the mapping routes.
  //
  // The wizard's availability question. Answered by the SAME gate the POST below enforces (same conditions, same
  // order), read with the STRICT flag reader, so a flag that could not be read (PL-165) is UNKNOWN: 503, never a
  // confident allowed:false. The POST keeps resolveProspectImportGate exactly as it was.
  if (req.method === 'GET') {
    const status = await resolveProspectImportAvailability(companyId);
    if (!status.allowed && isProspectImportGateEvaluationFailure(status.reason)) {
      return res.status(503).json({
        error: prospectImportClosedMessage(status.reason),
        code: 'IMPORT_STATUS_UNAVAILABLE',
      });
    }
    return res.status(200).json({
      allowed: status.allowed,
      reason: toPublicGateReason(status.reason, { companyId, route: 'csv GET' }),
      message: status.allowed ? null : prospectImportClosedMessage(status.reason),
    });
  }

  const gate = await resolveProspectImportGate(companyId);
  if (!gate.allowed) {
    if (gate.reason.startsWith('ingestion:')) {
      return res.status(404).json({
        error: 'Lead ingestion is not enabled.',
        code: 'LEAD_INGESTION_DISABLED',
        reason: toPublicGateReason(gate.reason.slice('ingestion:'.length), { companyId, route: 'csv' }),
      });
    }
    return res.status(404).json({
      error: prospectImportClosedMessage(gate.reason),
      code: 'PROSPECT_IMPORT_DISABLED',
      reason: toPublicGateReason(gate.reason, { companyId, route: 'csv' }),
    });
  }

  const body = isRecord(req.body) ? req.body : null;
  if (!body) return res.status(400).json({ error: 'a JSON object body is required' });

  // Refuse a tenant override rather than silently dropping it.
  for (const key of TENANT_OVERRIDE_KEYS) {
    if (key in body) {
      return res.status(400).json({
        error: `'${key}' is not accepted in the body — the tenant comes from the authenticated company_id`,
      });
    }
  }

  const records = body.records;
  if (!Array.isArray(records)) {
    return res.status(400).json({ error: 'records must be an array' });
  }
  if (records.length === 0) {
    return res.status(400).json({ error: 'records must not be empty' });
  }
  if (records.length > MAX_BATCH_SIZE) {
    return res.status(413).json({ error: `records exceeds the ${MAX_BATCH_SIZE} limit for one batch` });
  }
  if (!records.every(isRecord)) {
    return res.status(400).json({ error: 'every record must be an object' });
  }

  // G-2 (review C-2): every row of a file shares its header, so an opt-out column
  // under a spelling this contract does not accept refuses the WHOLE batch -
  // importing the rest would import opted-out people as contactable.
  for (const rec of records as Array<Record<string, unknown>>) {
    const variant = findUnsupportedOptOutKey(rec);
    if (variant) {
      return res.status(400).json({ error: unsupportedOptOutKeyMessage(variant), code: 'UNSUPPORTED_OPT_OUT_FIELD' });
    }
  }

  // Owner decision Q3: the uploader's "not an opt-out" column confirmations. Validated BEFORE anything is written,
  // and a malformed list refuses the batch (never silently dropped). Recorded below in the batch event; it is
  // deliberately NOT passed to ingestLeadBatch - it is a record of a decision, not a parser input.
  const confirmations = parseNotOptOutConfirmations(body.mapping);
  if (confirmations.ok === false) {
    return res.status(400).json({ error: confirmations.error, code: 'INVALID_NOT_OPT_OUT_CONFIRMATIONS' });
  }

  const ingestionRunId = typeof body.ingestionRunId === 'string' ? body.ingestionRunId : null;

  // Owner UAT 3: the original file name + the file's batch reference. RE-SANITIZED here (never trusted): no path,
  // no control/format characters, bounded. A malformed value records nothing and never refuses the import. It is
  // recorded only on THIS tenant's batch event and provenance rows - never in a record, a key or a digest.
  const importFile = parseImportFileReference(body.importFile);

  // PI-LDB D: field-level mapping provenance. The browser's description is
  // RE-VERIFIED against the tenant's stored profile (a request-supplied profile
  // id is never used); a malformed or unverifiable description only downgrades
  // the provenance, it never refuses the import.
  const verified = body.mapping === undefined ? null : await verifyImportMapping({
    organizationId: companyId,
    source: CSV_SOURCE,
    mapping: body.mapping,
    principalUserId: guard.principal.userId,
    now: new Date().toISOString(),
  }).catch(() => null);

  try {
    const result = await ingestLeadBatch({
      organizationId: companyId,          // the VERIFIED tenant, never the body's
      source: CSV_SOURCE,
      records: records as Array<Record<string, unknown>>,
      ingestionRunId,
      // CSV GA B-1: the orchestrator re-evaluates THIS route's gate at batch time (not the per-company
      // lead_ingestion row alone), so a GA-eligible company ingests and a suspension still stops the batch.
      tenantGate: () => resolveProspectImportGate(companyId),
      ...(importFile ? { importFile } : {}),
      ...(verified ? { mappingProvenance: { person: verified.person, account: verified.account } } : {}),
    });

    // ONE durable event per ADMITTED batch — never per record, and never for a
    // request the gate or the capability refused. Counts and the source constant
    // only: no email, name, or row payload reaches telemetry.
    trackEvent({
      type: 'lead.ingestion_batch',
      organizationId: companyId,          // VERIFIED, never the body's
      actorId: guard.principal.userId,
      entityId: ingestionRunId,
      dedupKey: ingestionRunId ? csvBatchDedupKey(ingestionRunId, records as Array<Record<string, unknown>>) : null,
      metadata: {
        source: result.source,
        total: result.total,
        succeeded: result.succeeded,
        failed: result.failed,
        // Projection-aware, so a run in which not one row reached
        // `lead_intelligence` cannot be read off telemetry as a clean success.
        // Counts only - no record identity reaches telemetry.
        projected: result.projected,
        notProjected: result.notProjected,
        // Owner decision Q3: column NAMES the uploader confirmed are not opt-outs. Names only - never a cell value.
        // Present only when the uploader confirmed at least one, so an import without any keeps its exact shape.
        ...(confirmations.columns.length ? { notOptOutConfirmations: confirmations.columns } : {}),
        // Owner UAT 3: which file this batch came from (tenant's own event only). Present only when sent.
        ...(importFile?.fileName ? { importFileName: importFile.fileName } : {}),
        ...(importFile?.batchRef ? { importBatchRef: importFile.batchRef } : {}),
        // CSV GA §12 (csvImportHistory.ts): the import history is read from THESE events - the outcome breakdown,
        // counts only, never a record identity or value.
        ...csvBatchHistoryMetadata(result.outcomes),
      },
    });

    // Identifiers, counts and outcomes only. `IngestionRecordOutcome` carries no
    // email, phone, name or row payload — the row's own external id is echoed
    // back so the operator can reconcile their upload against the file.
    return res.status(200).json({
      source: result.source,
      total: result.total,
      succeeded: result.succeeded,
      failed: result.failed,
      // `succeeded` is projection-blind by contract (contracts.ts:274-285), so
      // without these two the only number a non-browser client can read is
      // `succeeded === total` - the exact false success they were added for.
      projected: result.projected,
      notProjected: result.notProjected,
      outcomes: result.outcomes,
    });
  } catch (err) {
    // ingestLeadBatch throws only for a malformed batch envelope; per-record
    // failures are reported inside `outcomes` and are not errors.
    return res.status(400).json({ error: err instanceof Error ? err.message : 'ingestion failed' });
  }
}

/**
 * Owner brief 2026-12-07 §14 (Agent B) - A RETRIED CHUNK NEVER RUNS TWICE.
 *
 * The POST is wrapped in the EXISTING idempotency middleware (withIdempotency, the `api_idempotency_keys` store
 * that 43 routes already use: caller-scoped, payload-hashed, in-flight lock, completed answers replayed). The key:
 *   - the `Idempotency-Key` header when the client sends one (the wizard's per-chunk-attempt key, see B-needs.md);
 *   - otherwise, derived from the client-generated per-import `ingestionRunId` the wizard ALREADY sends with every
 *     chunk, plus a digest of THIS chunk's records (the same per-chunk identity the telemetry dedup key uses);
 *   - a POST with neither has no import identity to dedupe on and runs exactly as before.
 * So a re-sent chunk (a lost response, a proxy replay, a double submit) answers the FIRST execution's response and
 * never ingests again, never emits a second `lead.ingestion_batch` event; a concurrent duplicate gets 409
 * IDEMPOTENCY_IN_PROGRESS; the same key with a different payload gets 409 IDEMPOTENCY_CONFLICT.
 *
 * AUTH FIRST: the middleware refuses a caller it cannot authenticate (401 IDEMPOTENCY_PRINCIPAL_REQUIRED) before
 * anything runs, and the handler still performs every check of its own (kill switch, membership, PROSPECT_INGEST,
 * tenant gate). 401/403/429 and 5xx are never cached as completed. `authorize` reserves NOTHING when the tenant gate
 * is closed, so a refusal is never replayed after the gate opens; the handler answers that refusal itself.
 * The GET (availability status) is never wrapped.
 */
const CSV_IDEMPOTENCY_SCOPE = 'lead-ingestion-csv';

function csvChunkIdempotencyKey(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const runId = typeof body.ingestionRunId === 'string' ? body.ingestionRunId.trim() : '';
  if (!runId || !Array.isArray(body.records) || !body.records.every(isRecord)) return null;
  return csvBatchDedupKey(runId, body.records as Array<Record<string, unknown>>);
}

async function mayReserveCsvImport(req: NextApiRequest): Promise<boolean> {
  if (!isLeadIngestionEnabled()) return false;
  const companyId = typeof req.query.company_id === 'string' ? req.query.company_id : '';
  if (!UUID.test(companyId)) return false;
  return (await resolveProspectImportGate(companyId)).allowed === true;
}

const idempotentPost = withIdempotency(handler, {
  scope: CSV_IDEMPOTENCY_SCOPE,
  methods: ['POST'],
  authorize: mayReserveCsvImport,
});

async function csvRoute(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return handler(req, res);
  const supplied = String(req.headers?.['idempotency-key'] ?? '').trim();
  if (!supplied) {
    const derived = csvChunkIdempotencyKey(isRecord(req.body) ? req.body : null);
    if (!derived) return handler(req, res);
    if (!req.headers) (req as { headers: NextApiRequest['headers'] }).headers = {};
    req.headers['idempotency-key'] = derived;
  }
  return idempotentPost(req, res);
}

export default __createApiRoute(csvRoute, { route: '/api/lead-ingestion/csv' });
