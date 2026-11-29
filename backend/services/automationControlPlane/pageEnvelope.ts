/**
 * LOCAL STAND-IN for Agent E's `validatePageEnvelope` (C:/tmp/wsE2 backend/services/browserSecurity/pageReadResult.ts,
 * contracts/RESULT-REPORTING.md §12.2; register E-Q2). The body is copied unchanged from E at 6261fcf55, so that the
 * shared submitPage path (salesNav/loop.ts) applies ONE envelope rule for both engines before E's module is
 * integrated.
 *
 * INTEGRATION (Agent E reconciles): replace this file's body with
 *   export { validatePageEnvelope, type PageEnvelopeInput } from '../browserSecurity/pageReadResult';
 * or point loop.ts's import at E's module and delete this file. Do NOT keep two copies of the rule.
 *
 * Rule: outcome 'ok' | 'unknown'; an unknown page carries no leads; an ok page's leads is an array no longer than the
 * reservation (and MAX_SALESNAV_PAGE), with no prototype key at any depth, within the size cap; hasNextPage boolean |
 * null; listTotal null | a safe integer 0..10M. Pure; never throws.
 */
import { MAX_SALESNAV_PAGE } from '../salesNav/contract';

const PAGE_READ_RESULT_MAX_CHARS = 262_144;
const PAGE_READ_MAX_DEPTH = 6;
const PAGE_READ_MAX_NODES = 20_000;
const LIST_TOTAL_MAX = 10_000_000;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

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

const isSafeCount = (v: unknown, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
const leadCap = (maxLeads: unknown) =>
  (typeof maxLeads === 'number' && Number.isSafeInteger(maxLeads) && maxLeads >= 0 ? Math.min(maxLeads, MAX_SALESNAV_PAGE) : 0);

export interface PageEnvelopeInput {
  readonly outcome: unknown;
  readonly leads: unknown;
  readonly hasNextPage?: unknown;
  readonly listTotal?: unknown;
}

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
