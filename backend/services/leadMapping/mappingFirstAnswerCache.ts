/**
 * D-1 (owner decision, option (a), 2026-12-08) — reuse the FIRST AI mapping answer for free.
 *
 * The first AI answer a company gets for a file SHAPE is stored and reused, so a repeat request for the same shape
 * ("re-propose", or re-uploading the same file) makes no model call, holds and charges no credits, writes no usage
 * row, and returns the same answer.
 *
 * ─── WHERE IT SITS ────────────────────────────────────────────────────────
 * It wraps the MODEL PORT (`MappingProposer`), not the route's response. The inner proposer is the observed gateway
 * proposer, whose only path to the model is `runBilledAiCompletion` (credit hold -> aiGateway call -> confirm ->
 * usage). On a hit the inner is never called, so none of that happens. The engine still runs on every request with
 * the CURRENT file's samples, stored profile and the tenant's refusals, so caching the model's vote can never
 * resurrect a target the tenant refused since, or override an approved profile. On a miss this module only adds a
 * read before and a write after the unchanged inner call.
 *
 * ─── STORAGE: the existing api_idempotency_keys table (no migration) ──────
 *   scope            = 'csv_mapping_first_answer'
 *   caller_id        = 'company:<companyId>'          (the VERIFIED tenant; never a user, never the body)
 *   idempotency_key  = deriveFirstAnswerKey(request)  (the file shape, below)
 *   request_hash     = the same key                   (NOT NULL column; the shape IS the request identity here)
 *   status           = 'completed', response_status = 200
 *   response_body    = { format, answers[] } — the model's per-column answer fields ONLY (whitelist below)
 *   created_at       = when this answer was obtained  (read-time expiry and the purge both key on it)
 * Written by upsert on the existing UNIQUE index (scope, caller_id, idempotency_key), so an expired row is replaced.
 *
 * ─── THE KEY: the file SHAPE and the question, never a cell ───────────────
 * sha256 over a JSON array of:
 *   1. the key format version (CSV_MAPPING_FIRST_ANSWER_FORMAT);
 *   2. the prompt identity (gatewayProposer: provider, model, temperature, sha256 of the system prompt, and the user
 *      prompt format version) — a new model or prompt makes a new key;
 *   3. the target catalogue exactly as the model sees it (key, entity, label, dataType, in the order sent) — a new,
 *      removed or relabelled target makes a new key; `description` is not sent to the model, so it is not keyed;
 *   4. the headings, EXACT strings, sorted. Order-insensitive because the answer is per heading. NOT run through
 *      mappingScorer.normaliseHeader: that is lossy (it maps every non-Latin heading to '' and drops punctuation),
 *      so two different files would share a key and one would get the other's answer;
 *   5. the per-heading field descriptions (also sent to the model; not sample data), sorted by heading.
 * Sample values are deliberately NOT in the key (owner decision: the same shape reuses the first answer).
 *
 * ─── WHAT IS STORED, AND WHAT IS NOT ──────────────────────────────────────
 * Per column: sourceField, target, alternatives, reasoning, selfReportedConfidence, uncertain — the model's answer.
 * The transformation and the score/evidence the UI shows are NOT stored: the engine derives them deterministically
 * from this vote plus the current file on every request, which is what keeps a hit identical to the miss for the
 * same file. Never stored: any sample value or cell. The proposer only ever receives redacted samples, and as a last
 * guard a `reasoning` that contains any sample value it was given is dropped from the stored copy.
 *
 * ─── EXPIRY AND FAILURE ───────────────────────────────────────────────────
 *   - Read-time expiry: a row older than CSV_MAPPING_FIRST_ANSWER_TTL_DAYS is treated as absent (one constant; the
 *     owner's retention confirmation is pending). The purge job (csvMappingFirstAnswerPurgeCronJob) deletes them.
 *   - A READ error is a miss. A WRITE error after a successful model call still returns the answer. Both are logged
 *     with the tenant, a key prefix and the error CODE only — never the error text, which can echo row contents.
 *   - A model call that threw, or returned no entries, is not stored.
 *   - A stored body that does not validate against the current request (unknown target, unknown heading, bad shape)
 *     is a miss; it is never returned.
 */
import { createHash } from 'node:crypto';
import { LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY, modelFacingTargets, type MappingPromptIdentity } from './gatewayProposer';
import type { MappingProposer, ProposalFromModel, ProposerRequest } from './mappingTypes';

export { CSV_MAPPING_FIRST_ANSWER_SCOPE } from './mappingFirstAnswerScope';
import { CSV_MAPPING_FIRST_ANSWER_SCOPE } from './mappingFirstAnswerScope';
/** Read-time expiry AND purge age. The owner's retention confirmation is pending: keep it to this one constant. */
export const CSV_MAPPING_FIRST_ANSWER_TTL_DAYS = 30;
const TTL_MS = CSV_MAPPING_FIRST_ANSWER_TTL_DAYS * 24 * 60 * 60 * 1000;
/** Bump to invalidate every stored answer (key AND body format). */
export const CSV_MAPPING_FIRST_ANSWER_FORMAT = 'csv-mapping-first-answer.v1';
const TABLE = 'api_idempotency_keys';
const ON_CONFLICT = 'scope,caller_id,idempotency_key';
/** A sample shorter than this is too common a string to scrub reasoning on (it would match ordinary words). */
const MIN_SCRUB_SAMPLE_CHARS = 4;

export const firstAnswerCallerId = (companyId: string): string => `company:${companyId}`;

type ShapeRequest = Pick<ProposerRequest, 'headers' | 'fieldDescriptions' | 'allowedTargets'>;

export function deriveFirstAnswerKey(
  request: ShapeRequest,
  identity: MappingPromptIdentity = LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY,
): string {
  const headers = [...request.headers].sort();
  const descriptions = Object.entries(request.fieldDescriptions ?? {})
    .filter(([h]) => request.headers.includes(h))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const material = JSON.stringify([
    CSV_MAPPING_FIRST_ANSWER_FORMAT,
    [identity.provider, identity.model, identity.temperature, identity.systemPromptSha256, identity.userPromptFormat],
    modelFacingTargets(request.allowedTargets).map((t) => [t.key, t.entity, t.label, t.dataType]),
    headers,
    descriptions,
  ]);
  return `v1:${createHash('sha256').update(material).digest('hex')}`;
}

/** The minimal PostgREST builder surface used here (the write seam `ownedDbTable` returns a superset). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TableFn = (name: string) => any;
type LogFn = (line: string, payload: Record<string, unknown>) => void;

export interface FirstAnswerCacheDeps {
  /** Test seam. Default: the repository write seam `ownedDbTable`, resolved at call time. */
  table?: TableFn;
  now?: () => number;
  log?: LogFn;
}

const defaultLog: LogFn = (line, payload) => console.warn(line, JSON.stringify(payload));

async function resolveTable(deps: FirstAnswerCacheDeps): Promise<TableFn> {
  if (deps.table) return deps.table;
  // Resolved at call time so the mapping route and engine stay loadable without database configuration.
  return (await import('../../db/writeOwner')).ownedDbTable;
}

const errorFields = (e: unknown): { errorCode: string | null; errorName: string | null } => {
  const o = (e && typeof e === 'object' ? e : {}) as { code?: unknown; name?: unknown };
  return {
    errorCode: typeof o.code === 'string' ? o.code : null,
    errorName: typeof o.name === 'string' ? o.name : null,
  };
};

type StoredAnswer = {
  sourceField: string;
  target: string;
  alternatives?: string[];
  reasoning?: string;
  selfReportedConfidence?: number;
  uncertain?: boolean;
};

/** Whitelist the answer fields and drop a reasoning that echoes a sample value. Never stores anything else. */
function toStoredAnswers(answers: readonly ProposalFromModel[], request: ProposerRequest): StoredAnswer[] {
  const samples = Object.values(request.samples ?? {})
    .flat()
    .filter((s): s is string => typeof s === 'string' && s.trim().length >= MIN_SCRUB_SAMPLE_CHARS)
    .map((s) => s.trim().toLowerCase());
  return answers.map((a) => {
    const out: StoredAnswer = { sourceField: a.sourceField, target: a.target };
    if (Array.isArray(a.alternatives)) out.alternatives = a.alternatives.filter((x) => typeof x === 'string');
    if (typeof a.reasoning === 'string') {
      const lower = a.reasoning.toLowerCase();
      if (!samples.some((s) => lower.includes(s))) out.reasoning = a.reasoning;
    }
    if (typeof a.selfReportedConfidence === 'number') out.selfReportedConfidence = a.selfReportedConfidence;
    if (typeof a.uncertain === 'boolean') out.uncertain = a.uncertain;
    return out;
  });
}

/** A stored body is used only if every entry is still valid for THIS request. */
function validStoredAnswers(body: unknown, request: ProposerRequest): ProposalFromModel[] | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { format?: unknown; answers?: unknown };
  if (b.format !== CSV_MAPPING_FIRST_ANSWER_FORMAT || !Array.isArray(b.answers) || b.answers.length === 0) return null;
  const headers = new Set(request.headers);
  const targets = new Set(request.allowedTargets.map((t) => t.key as string));
  const out: ProposalFromModel[] = [];
  for (const raw of b.answers) {
    if (!raw || typeof raw !== 'object') return null;
    const a = raw as Record<string, unknown>;
    if (typeof a.sourceField !== 'string' || !headers.has(a.sourceField)) return null;
    if (typeof a.target !== 'string' || !targets.has(a.target)) return null;
    if (a.alternatives !== undefined && !(Array.isArray(a.alternatives) && a.alternatives.every((x) => typeof x === 'string' && targets.has(x)))) return null;
    if (a.reasoning !== undefined && typeof a.reasoning !== 'string') return null;
    if (a.selfReportedConfidence !== undefined && !(typeof a.selfReportedConfidence === 'number' && a.selfReportedConfidence >= 0 && a.selfReportedConfidence <= 1)) return null;
    if (a.uncertain !== undefined && typeof a.uncertain !== 'boolean') return null;
    const p: ProposalFromModel = { sourceField: a.sourceField, target: a.target };
    if (a.alternatives !== undefined) p.alternatives = a.alternatives as string[];
    if (a.reasoning !== undefined) p.reasoning = a.reasoning as string;
    if (a.selfReportedConfidence !== undefined) p.selfReportedConfidence = a.selfReportedConfidence as number;
    if (a.uncertain !== undefined) p.uncertain = a.uncertain as boolean;
    out.push(p);
  }
  return out;
}

export type FirstAnswerOutcome = 'hit' | 'miss' | 'expired' | 'bypassed';

export interface FirstAnswerCachingProposer {
  proposer: MappingProposer;
  /** What the last call did; null before any call. */
  outcome: () => FirstAnswerOutcome | null;
}

export function createFirstAnswerCachingProposer(
  ctx: { companyId: string },
  inner: MappingProposer,
  deps: FirstAnswerCacheDeps = {},
): FirstAnswerCachingProposer {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? defaultLog;
  const callerId = firstAnswerCallerId(ctx.companyId);
  let last: FirstAnswerOutcome | null = null;

  const proposer: MappingProposer = async (request) => {
    if (request.headers.length === 0) {
      last = 'bypassed';
      return inner(request);
    }

    let key: string | null = null;
    try {
      key = deriveFirstAnswerKey(request);
    } catch (e) {
      log('[lead-mapping] csv_mapping_first_answer_key_unavailable', { organizationId: ctx.companyId, ...errorFields(e) });
    }
    if (key === null) {
      last = 'bypassed';
      return inner(request);
    }
    const keyPrefix = key.slice(0, 15);

    // ── READ: any failure is a miss ──────────────────────────────────────
    let outcome: FirstAnswerOutcome = 'miss';
    try {
      const table = await resolveTable(deps);
      const { data, error } = await table(TABLE)
        .select('response_body, created_at')
        .eq('scope', CSV_MAPPING_FIRST_ANSWER_SCOPE)
        .eq('caller_id', callerId)
        .eq('idempotency_key', key)
        .eq('status', 'completed')
        .maybeSingle();
      if (error) throw error;
      if (data) {
        const age = now() - Date.parse(String((data as { created_at?: unknown }).created_at));
        if (!Number.isFinite(age) || age > TTL_MS) {
          outcome = 'expired';
        } else {
          const answers = validStoredAnswers((data as { response_body?: unknown }).response_body, request);
          if (answers) {
            last = 'hit';
            return answers;
          }
        }
      }
    } catch (e) {
      log('[lead-mapping] csv_mapping_first_answer_read_failed', { organizationId: ctx.companyId, keyPrefix, ...errorFields(e) });
    }

    // ── MISS: exactly today's call. A throw propagates (the engine degrades) and nothing is stored. ──
    last = outcome;
    const answers = await inner(request);
    if (!Array.isArray(answers) || answers.length === 0) return answers;

    // ── WRITE: any failure is logged; the answer is returned regardless ──
    try {
      const table = await resolveTable(deps);
      const stamp = new Date(now()).toISOString();
      const body = JSON.parse(JSON.stringify({ format: CSV_MAPPING_FIRST_ANSWER_FORMAT, answers: toStoredAnswers(answers, request) }));
      const { error } = await table(TABLE).upsert(
        {
          scope: CSV_MAPPING_FIRST_ANSWER_SCOPE,
          caller_id: callerId,
          idempotency_key: key,
          request_hash: key,
          status: 'completed',
          response_status: 200,
          response_body: body,
          last_error: null,
          locked_at: null,
          request_id: null,
          created_at: stamp,
          updated_at: stamp,
        },
        { onConflict: ON_CONFLICT },
      );
      if (error) throw error;
    } catch (e) {
      log('[lead-mapping] csv_mapping_first_answer_write_failed', { organizationId: ctx.companyId, keyPrefix, ...errorFields(e) });
    }
    return answers;
  };

  return { proposer, outcome: () => last };
}

export interface FirstAnswerPurgeResult {
  ok: boolean;
  deleted: number;
  cutoff: string;
  errorCode?: string | null;
}

/**
 * Deletes ONLY rows of scope 'csv_mapping_first_answer' whose created_at is older than the TTL. Never touches another
 * scope. Never throws.
 */
export async function purgeExpiredCsvMappingFirstAnswers(deps: FirstAnswerCacheDeps = {}): Promise<FirstAnswerPurgeResult> {
  const cutoff = new Date((deps.now ?? Date.now)() - TTL_MS).toISOString();
  try {
    const table = await resolveTable(deps);
    const { data, error } = await table(TABLE)
      .delete()
      .eq('scope', CSV_MAPPING_FIRST_ANSWER_SCOPE)
      .lt('created_at', cutoff)
      .select('id');
    if (error) return { ok: false, deleted: 0, cutoff, errorCode: errorFields(error).errorCode };
    return { ok: true, deleted: Array.isArray(data) ? data.length : 0, cutoff };
  } catch (e) {
    return { ok: false, deleted: 0, cutoff, errorCode: errorFields(e).errorCode };
  }
}
