import { ACCEPTED_READER_VERSIONS, MAX_SALESNAV_PAGE, canonicalMemberId } from '../salesNav/contract';

/**
 * Agent E - THE page-read result schema and its validator (RESULT-REPORTING.md section 4; register E-Q2).
 *
 * Two levels, the SAME rule on both engines:
 *   ENVELOPE  size cap, prototype keys, the outcome / code pair, lead count above the reservation, wrong types at the
 *             envelope level -> the WHOLE page is unknown / page_unconfirmed: never trusted, nothing ingested;
 *   LEAD      a single lead failing per-field validation is DROPPED and COUNTED - that is the shared submitPage
 *             path's fromWire (ingestAdapter.ts) on both engines (its `rejected` count); this module never drops or
 *             rewrites a lead itself, so the two engines cannot drift.
 *
 *   validateReaderResultJson   the Playwright worker: the ONE JSON string the isolated world returned
 *                              (isolatedPageEval.ts), parsed here with a prototype-key reviver, depth and node limits;
 *   validatePageEnvelope       the submitPage input of EITHER engine (the extension's /pages body or the worker's
 *                              page) - for B to call in the shared submitPage path (see RESULT-REPORTING.md 7).
 * Pure; never throws.
 */

export const PAGE_READ_RESULT_MAX_CHARS = 262_144;
export const PAGE_READ_MAX_DEPTH = 6;
export const PAGE_READ_MAX_NODES = 20_000;
export const LIST_TOTAL_MAX = 10_000_000;
export const SKIPPED_MAX = 1_000;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type PageUnknownCode = 'page_position_mismatch' | 'structure_unrecognised' | 'page_unconfirmed';

export type ValidatedReaderResult =
  | { readonly kind: 'read'; readonly leads: readonly unknown[]; readonly hasNextPage: boolean | null; readonly listTotal: number | null; readonly readerVersion: string }
  | { readonly kind: 'unknown'; readonly unknownCode: PageUnknownCode; readonly readerVersion: string | null; readonly reason: string }
  | { readonly kind: 'stop'; readonly outcome: 'auth_expired' | 'rate_limited' | 'refused'; readonly code: string; readonly readerVersion: string }
  | { readonly kind: 'reader_failed'; readonly code: string; readonly readerVersion: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Walk a parsed value: a forbidden key, too deep or too many nodes -> the reason, else null. */
function structureProblem(value: unknown, maxDepth = PAGE_READ_MAX_DEPTH, maxNodes = PAGE_READ_MAX_NODES): string | null {
  let nodes = 0;
  const stack: Array<{ v: unknown; d: number }> = [{ v: value, d: 0 }];
  while (stack.length) {
    const { v, d } = stack.pop()!;
    nodes += 1;
    if (nodes > maxNodes) return 'too_many_nodes';
    if (v === null || typeof v !== 'object') continue;
    if (d >= maxDepth) return 'too_deep';
    if (Array.isArray(v)) { for (const x of v) stack.push({ v: x, d: d + 1 }); continue; }
    if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return 'not_plain_object';
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) return 'forbidden_key';
      stack.push({ v: (v as Record<string, unknown>)[k], d: d + 1 });
    }
  }
  return null;
}

/** Parse an UNTRUSTED JSON string: size cap, prototype keys refused at any depth, depth and node limits. */
export function parseUntrustedJson(json: unknown, maxChars = PAGE_READ_RESULT_MAX_CHARS):
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } {
  if (typeof json !== 'string') return { ok: false, reason: 'not_string' };
  if (json.length < 2 || json.length > maxChars) return { ok: false, reason: 'size' };
  let value: unknown;
  try {
    value = JSON.parse(json, (k, v) => { if (FORBIDDEN_KEYS.has(k)) throw new Error('forbidden_key'); return v; });
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message === 'forbidden_key' ? 'forbidden_key' : 'not_json' };
  }
  const problem = structureProblem(value);
  return problem ? { ok: false, reason: problem } : { ok: true, value };
}

const READER_TOP_KEYS: ReadonlySet<string> = new Set([
  'ok', 'outcome', 'outcome_code', 'code', 'message', 'leads', 'skipped', 'source', 'has_next_page', 'list_total', 'reader_version',
]);
/** The reader's own closed outcome / code pairs (lib/salesnav/salesNavPageReader.js readSalesNavPage). */
const STOP_CODES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  unknown: ['PAGE_POSITION_MISMATCH', 'PAGE_NOT_RECOGNISED', 'RENDER_TIMEOUT'],
  auth_expired: ['LOGIN_OR_CHECKPOINT'],
  rate_limited: ['LINKEDIN_RATE_NOTICE'],
  refused: ['OFF_ALLOWLIST_REDIRECT', 'MEMBER_MISMATCH'],
});
const READER_FAIL_CODES: readonly string[] = ['PARAMS_OUT_OF_BOUNDS', 'POSITION_RULE_MISSING'];
const UNKNOWN_CODE: Readonly<Record<string, PageUnknownCode>> = Object.freeze({
  PAGE_POSITION_MISMATCH: 'page_position_mismatch', PAGE_NOT_RECOGNISED: 'structure_unrecognised', RENDER_TIMEOUT: 'page_unconfirmed',
});

export interface ReaderResultContext {
  /** The reservation for this page (the command's maxLeads). */
  readonly maxLeads: number;
  /** The commanded page index (the reader echoes it in source.page_index). */
  readonly pageIndex: number;
  readonly acceptedReaderVersions?: readonly string[];
}

const unconfirmed = (reason: string, readerVersion: string | null = null): ValidatedReaderResult =>
  ({ kind: 'unknown', unknownCode: 'page_unconfirmed', readerVersion, reason });
const isSafeCount = (v: unknown, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
const leadCap = (maxLeads: unknown) =>
  (typeof maxLeads === 'number' && Number.isSafeInteger(maxLeads) && maxLeads >= 0 ? Math.min(maxLeads, MAX_SALESNAV_PAGE) : 0);

/** The reader's result object (already parsed) -> the validated outcome. Envelope failure -> unknown/page_unconfirmed. */
export function validateReaderResultValue(r: unknown, ctx: ReaderResultContext): ValidatedReaderResult {
  if (!isPlainObject(r)) return unconfirmed('not_object');
  const problem = structureProblem(r);
  if (problem) return unconfirmed(problem);
  for (const k of Object.keys(r)) if (!READER_TOP_KEYS.has(k)) return unconfirmed('unexpected_key');
  const accepted = ctx.acceptedReaderVersions ?? ACCEPTED_READER_VERSIONS;
  if (typeof r.reader_version !== 'string' || !accepted.includes(r.reader_version)) return unconfirmed('reader_version');
  const readerVersion = r.reader_version;

  if (r.ok === false) {
    return typeof r.code === 'string' && READER_FAIL_CODES.includes(r.code)
      ? { kind: 'reader_failed', code: r.code, readerVersion }
      : unconfirmed('reader_fail_code', readerVersion);
  }
  if (r.ok !== true) return unconfirmed('ok_not_boolean', readerVersion);

  if (r.outcome === 'read') {
    if (r.outcome_code !== undefined && r.outcome_code !== null) return unconfirmed('read_with_code', readerVersion);
    if (!Array.isArray(r.leads)) return unconfirmed('leads_not_array', readerVersion);
    if (r.leads.length > leadCap(ctx.maxLeads)) return unconfirmed('leads_over_reservation', readerVersion);
    if (r.skipped !== undefined && !isSafeCount(r.skipped, SKIPPED_MAX)) return unconfirmed('skipped', readerVersion);
    if (r.has_next_page !== undefined && r.has_next_page !== null && typeof r.has_next_page !== 'boolean') return unconfirmed('has_next_page', readerVersion);
    if (r.list_total !== undefined && r.list_total !== null && !isSafeCount(r.list_total, LIST_TOTAL_MAX)) return unconfirmed('list_total', readerVersion);
    if (r.source !== undefined) {
      const s = r.source;
      if (!isPlainObject(s)) return unconfirmed('source', readerVersion);
      for (const k of Object.keys(s)) if (!['url_kind', 'list_name', 'page_index'].includes(k)) return unconfirmed('source_key', readerVersion);
      if (s.page_index !== ctx.pageIndex) return unconfirmed('source_page_index', readerVersion);
      if (s.list_name !== undefined && (typeof s.list_name !== 'string' || s.list_name.length > 200)) return unconfirmed('list_name', readerVersion);
      if (s.url_kind !== undefined && typeof s.url_kind !== 'string') return unconfirmed('url_kind', readerVersion);
    }
    return {
      kind: 'read', leads: r.leads,
      hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
      listTotal: typeof r.list_total === 'number' ? r.list_total : null,
      readerVersion,
    };
  }

  const codes = typeof r.outcome === 'string' ? STOP_CODES[r.outcome] : undefined;
  if (!codes || typeof r.outcome_code !== 'string' || !codes.includes(r.outcome_code)) return unconfirmed('outcome_code_pair', readerVersion);
  // a stop carries no data
  if (!Array.isArray(r.leads) || r.leads.length !== 0) return unconfirmed('stop_with_leads', readerVersion);
  if ((r.has_next_page ?? null) !== null || (r.list_total ?? null) !== null) return unconfirmed('stop_with_data', readerVersion);
  if (r.outcome === 'unknown') return { kind: 'unknown', unknownCode: UNKNOWN_CODE[r.outcome_code], readerVersion, reason: r.outcome_code };
  return { kind: 'stop', outcome: r.outcome as 'auth_expired' | 'rate_limited' | 'refused', code: r.outcome_code, readerVersion };
}

/** The worker's ONE isolated-world string -> the validated outcome. */
export function validateReaderResultJson(json: unknown, ctx: ReaderResultContext): ValidatedReaderResult {
  const parsed = parseUntrustedJson(json);
  if (parsed.ok === false) return unconfirmed(parsed.reason);
  return validateReaderResultValue(parsed.value, ctx);
}

/**
 * The worker's read expression returns { r: reader result, m: <member urn the DOM shows> }. Validate the wrapper,
 * then the reader result. Agent E (review MEDIUM 2): `m` comes from the DOM, which page scripts control, so it is
 * UNTRUSTED and can only refuse. The trusted member is `serverMember` (serverIdentity.memberFromServerBytes over the
 * navigation's server bytes):
 *   serverMember present: it must be the acting member (else MEMBER_MISMATCH), and a DOM member that disagrees
 *                         with it makes the page unconfirmed (the page rewrote its identity);
 *   serverMember absent:  the DOM member must still be the acting member (refuse-only); the positive identity proof
 *                         for the drive is the server-byte check on the neutral page at session open.
 */
export function validateWorkerReadJson(
  json: unknown, ctx: ReaderResultContext & { readonly actingMemberUrn: string; readonly serverMember?: string | null },
): ValidatedReaderResult {
  const parsed = parseUntrustedJson(json);
  if (parsed.ok === false) return unconfirmed(parsed.reason);
  const w = parsed.value;
  if (!isPlainObject(w)) return unconfirmed('wrapper_not_object');
  const keys = Object.keys(w);
  if (keys.length !== 2 || !keys.includes('r') || !keys.includes('m')) return unconfirmed('wrapper_keys');
  if (w.m !== null && typeof w.m !== 'string') return unconfirmed('member_type');
  const v = validateReaderResultValue(w.r, ctx);
  if (v.kind !== 'read') return v;
  const shown = canonicalMemberId(w.m);
  const acting = canonicalMemberId(ctx.actingMemberUrn);
  const server = ctx.serverMember ? canonicalMemberId(ctx.serverMember) : null;
  if (ctx.serverMember && !server) return unconfirmed('server_member_malformed', v.readerVersion);
  // re-review LOW 1: a server member that is not the acting member is MEMBER_MISMATCH FIRST - a forged DOM must never
  // turn a real account mismatch into a softer 'conflict' outcome
  if (server && server !== acting) return { kind: 'stop', outcome: 'refused', code: 'MEMBER_MISMATCH', readerVersion: v.readerVersion };
  if (server && shown && shown !== server) return unconfirmed('member_conflict', v.readerVersion);
  if (!shown || !acting || shown !== acting) return { kind: 'stop', outcome: 'refused', code: 'MEMBER_MISMATCH', readerVersion: v.readerVersion };
  return v;
}

export interface PageEnvelopeInput {
  readonly outcome: unknown;
  readonly leads: unknown;
  readonly hasNextPage?: unknown;
  readonly listTotal?: unknown;
}

/**
 * THE submitPage envelope rule for BOTH engines (register E-Q2): outcome 'ok' | 'unknown'; an unknown page carries no
 * leads; an ok page's leads is an array no longer than the reservation (and MAX_SALESNAV_PAGE), with no prototype
 * key at any depth, within the size cap; hasNextPage boolean | null; listTotal null | a safe integer 0..10M.
 * A failure -> the caller records the page unknown/page_unconfirmed (nothing ingested). Per-lead problems are NOT
 * checked here: fromWire drops and counts them.
 */
export function validatePageEnvelope(input: PageEnvelopeInput, ctx: { readonly maxLeads: unknown }):
  { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!input || typeof input !== 'object') return { ok: false, reason: 'not_object' };
  if (input.outcome === 'unknown') {
    if (input.leads !== undefined && input.leads !== null && !(Array.isArray(input.leads) && input.leads.length === 0)) return { ok: false, reason: 'unknown_with_leads' };
    return { ok: true };
  }
  if (input.outcome !== 'ok') return { ok: false, reason: 'outcome' };
  if (!Array.isArray(input.leads)) return { ok: false, reason: 'leads_not_array' };
  if (input.leads.length > leadCap(ctx.maxLeads)) return { ok: false, reason: 'leads_over_reservation' };
  const problem = structureProblem(input.leads);
  if (problem) return { ok: false, reason: problem };
  let size = 0;
  try { size = JSON.stringify(input.leads).length; } catch { return { ok: false, reason: 'not_serialisable' }; }
  if (size > PAGE_READ_RESULT_MAX_CHARS) return { ok: false, reason: 'size' };
  if (input.hasNextPage !== undefined && input.hasNextPage !== null && typeof input.hasNextPage !== 'boolean') return { ok: false, reason: 'has_next_page' };
  if (input.listTotal !== undefined && input.listTotal !== null && !isSafeCount(input.listTotal, LIST_TOTAL_MAX)) return { ok: false, reason: 'list_total' };
  return { ok: true };
}
