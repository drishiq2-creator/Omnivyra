/**
 * Prospect import — client data layer.
 *
 * Follows the repository's `*Client.ts` convention
 * (components/lead-intelligence/leadIntelligenceClient.ts): thin `apiFetch`
 * wrappers, no state, no caching policy of its own. The import flow is a
 * sequence of explicit user-initiated actions, so unlike the lead list there
 * is no SWR key here — nothing should background-revalidate an import.
 */

import { apiFetch } from '@/lib/apiFetch';
import type { MappingProposalResponse } from '@/lib/prospects/import/types';

/** A refusal the UI needs to distinguish, not just display. */
export class ImportApiError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ImportApiError';
  }

  /** The gate's own answer: this company does not have importing switched on. */
  get isGateClosed(): boolean {
    return this.code === 'LEAD_INGESTION_DISABLED' || this.code === 'PROSPECT_IMPORT_DISABLED';
  }

  /** Saving a mapping for REUSE is unavailable; this import is unaffected. */
  get isProfileStoreUnavailable(): boolean {
    return this.code === 'MAPPING_PROFILE_STORE_UNAVAILABLE';
  }
}

async function readError(res: Response): Promise<ImportApiError> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  return new ImportApiError(
    body.error || `The request failed (HTTP ${res.status}).`,
    body.code ?? null,
    res.status,
  );
}

/**
 * Whether THIS company may import, asked before a file is chosen.
 *
 * Three answers, never two: `allowed`, `blocked` (the server said no, with its
 * own message; or a 403, which refuses THIS user and is reported as a permission
 * answer), or `unavailable` (the check itself could not be completed: a 503
 * IMPORT_STATUS_UNAVAILABLE, a 401, any other non-200, a network failure, or a
 * malformed body). `unavailable` is NEVER presented as "not enabled" - the
 * import may well be enabled - and it is never read as `allowed` either.
 */
export type ImportAvailability =
  | { state: 'allowed' }
  | { state: 'blocked'; reason: string; message: string }
  | { state: 'unavailable' };

/** Shown when the server refuses THIS user (403): a permission answer, never a retry prompt. */
export const IMPORT_NOT_PERMITTED_MESSAGE =
  "You don't have permission to import into this company. A Company Admin can give you import access.";

export async function getImportAvailability(companyId: string, signal?: AbortSignal): Promise<ImportAvailability> {
  let res: Response;
  try {
    res = await apiFetch(`/api/lead-ingestion/csv?company_id=${encodeURIComponent(companyId)}`, {
      method: 'GET',
      signal,
    });
  } catch {
    return { state: 'unavailable' };
  }
  // GAP-CSV-05 (2026-12-09): a 403 is the server's definite NO for THIS user (not a member of the company, or no import
  // permission). It is not a transient fault, so it is a blocked state (no retry button) that names the permission,
  // never "temporarily unavailable... try again". A 401 (signed out) and every other non-200 stay `unavailable`.
  if (res.status === 403) return { state: 'blocked', reason: 'not_permitted', message: IMPORT_NOT_PERMITTED_MESSAGE };
  if (res.status !== 200) return { state: 'unavailable' };
  const body = (await res.json().catch(() => null)) as
    | { allowed?: unknown; reason?: unknown; message?: unknown }
    | null;
  if (!body || typeof body.allowed !== 'boolean') return { state: 'unavailable' };
  if (body.allowed) return { state: 'allowed' };
  return {
    state: 'blocked',
    reason: typeof body.reason === 'string' ? body.reason : '',
    message:
      typeof body.message === 'string' && body.message.trim() !== ''
        ? body.message
        : 'Prospect importing is not available for this company.',
  };
}

/**
 * Asks the server what the columns mean.
 *
 * Sends headings and a few representative values per column — never the rows.
 * Call it again with the same headings to re-propose after a correction; that
 * is a cheap recomputation on retained state, not a new upload.
 */
export async function requestMappingProposal(args: {
  companyId: string;
  source: string;
  headers: readonly string[];
  samples: Readonly<Record<string, readonly string[]>>;
  fieldDescriptions?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}): Promise<MappingProposalResponse> {
  const res = await apiFetch(
    `/api/lead-ingestion/mapping-proposal?company_id=${encodeURIComponent(args.companyId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: args.source,
        headers: args.headers,
        samples: args.samples,
        ...(args.fieldDescriptions ? { fieldDescriptions: args.fieldDescriptions } : {}),
      }),
      signal: args.signal,
    },
  );
  if (!res.ok) throw await readError(res);
  return res.json();
}

/**
 * Asks the server to remember this mapping for next time.
 *
 * Expected to fail with `MAPPING_PROFILE_STORE_UNAVAILABLE` until the profile
 * store lands. The caller treats that as "not available yet", never as an
 * import failure — the mapping still applies to the import in progress.
 */
export async function approveMappingProfile(args: {
  companyId: string;
  source: string;
  schemaFingerprint: string;
  headers: readonly string[];
  entries: ReadonlyArray<{
    sourceField: string;
    target: string | null;
    transformation: string;
    decision: 'approved' | 'rejected' | 'ignored';
    mappingMethod:
      | 'approved_profile_match'
      | 'high_confidence_suggestion'
      | 'tenant_confirmed'
      | 'tenant_override';
  }>;
  idempotencyKey: string;
}): Promise<{ profileId: string; version: number }> {
  const res = await apiFetch(
    `/api/lead-ingestion/mapping-approval?company_id=${encodeURIComponent(args.companyId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': args.idempotencyKey,
      },
      body: JSON.stringify({
        source: args.source,
        schemaFingerprint: args.schemaFingerprint,
        headers: args.headers,
        entries: args.entries,
      }),
    },
  );
  if (!res.ok) throw await readError(res);
  return res.json();
}

/**
 * A run id for one import.
 *
 * `crypto.randomUUID` is available in every browser this app supports; the
 * fallback exists so a jsdom test without it does not have to stub the global.
 */
export function newRunId(): string {
  const c = typeof crypto !== 'undefined' ? crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `run-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * The idempotency key for a mapping approval.
 *
 * ─── WHY THE DECISIONS ARE PART OF THE KEY ────────────────────────────────
 * The obvious key is `company:fingerprint`, and it is wrong. `withIdempotency`
 * hashes the request body and answers 409 IDEMPOTENCY_CONFLICT when a key is
 * reused with a different payload. So a tenant who approves a mapping, later
 * changes their mind about one column, and approves again for the SAME file
 * layout would be refused — which is exactly the case a versioned profile
 * table exists to support (`source_mapping_profiles` has a `version` column
 * and a `superseded_at`, so a second decision is expected, not an error).
 *
 * Including a digest of the decisions makes the key identify the DECISION
 * rather than the schema. A genuine retry of the same decision replays; a
 * changed decision is a new unit of work and becomes the next version.
 */
export function mappingApprovalKey(
  companyId: string,
  schemaFingerprint: string,
  entries: ReadonlyArray<{ sourceField: string; target: string | null; transformation: string; decision: string }>,
): string {
  // Sorted so the key does not depend on column order, and compact so it stays
  // well inside a header value.
  const canonical = [...entries]
    .map((e) => `${e.sourceField}>${e.target ?? 'null'}:${e.transformation}:${e.decision}`)
    .sort()
    .join('|');

  // A small non-cryptographic digest: this identifies a request, it does not
  // protect anything, and `crypto.subtle` is async which would make every
  // caller async for no benefit.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + ch + i, 0x85ebca6b) >>> 0;
  }
  const digest = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;

  return `mapping-approval:${companyId}:${schemaFingerprint.slice(0, 16)}:${digest}`;
}
