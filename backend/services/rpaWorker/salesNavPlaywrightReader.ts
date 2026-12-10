import { EngineNotAttemptedError, type EnginePageCommand, type EngineReadPage, type EngineStopReport } from '../salesNav/loop';
import { isCommandedPage, parseSalesNavUrl } from '../salesNav/contract';
import { loadSalesNavReaderScript, readerExpression } from './salesNavReaderScript';
import { validateReaderResultValue, validateWorkerReadJson, type ValidatedReaderResult } from '../browserSecurity/pageReadResult';
import { navigationVerdict, type SecureBrowsingTarget } from '../browserSecurity/secureBrowserContext';
import { memberFromServerBytes } from '../browserSecurity/serverIdentity';

/**
 * Workstream B: the Playwright worker's Sales Navigator PAGE READ for the in-process driver
 * (salesNav/loop.ts driveRunUnderLease). It is the extension's read step, server-side, behind Agent E's browser
 * security boundary (docs/automation-control-plane/contracts/RESULT-REPORTING.md):
 *
 *   1. the page is gone before anything happened         -> EngineNotAttemptedError (the ONLY not-attempted outcome:
 *                                                           the driver pauses paused_engine_unavailable/engine_offline)
 *   2. the command is not an allowed Sales Navigator page -> close refused/url_not_allowed, pageDisposition
 *                                                           'not_attempted' (nothing was navigated)
 *   3. navigate through the SECURE target only (browserSecurity/secureBrowserContext: route guard + egress proxy) and
 *      check EVERY main-frame hop, the network URL and the page URL against the navigation allow-list:
 *        a hop off the list            -> close refused/url_not_allowed (OFF_ALLOWLIST_REDIRECT); nothing is read
 *        C2: HTTP 429 on the main document  -> close rate_limited/site_rate_limit, retryAfterAt ONLY when the site
 *                                         STATED a Retry-After (seconds or HTTP date; never inferred, clamped to 7 days)
 *        no response / other HTTP >= 400 / pushState divergence -> unknown/page_unconfirmed (the page WAS attempted)
 *   4. evaluate THE ONE reader (lib/salesnav, bytes unchanged) in a CDP ISOLATED WORLD with a deadline; the world
 *      returns ONE size-checked JSON string { r: reader result, m: the member the page shows }
 *   5. validate it (browserSecurity/pageReadResult): an envelope failure -> unknown/page_unconfirmed; a 'read' whose
 *      SERVER-byte member (serverIdentity, read in Node from the navigation's response bodies) is not the acting
 *      member -> close refused/member_mismatch; a DOM member that contradicts the server's -> unconfirmed; the leads go to
 *      submitPage UNCHANGED, where fromWire drops and counts any single bad lead - exactly as for the extension.
 *   Mapping (the extension's, li15Worker.js snOutcomeCall + the /pages body):
 *     read -> 'ok'; unknown -> 'unknown' + code map; auth_expired -> pause (checkpoint | logged_out from the final URL);
 *     rate_limited -> close site_rate_limit; refused -> close member_mismatch | url_not_allowed;
 *     the reader's own parameter failure -> close failed/internal_error. Stops are also reported through `onStop`.
 *
 * Nothing on the page is clicked, typed or submitted. This module never launches, never restores, never logs page
 * content; the target comes from openSalesNavReaderSession (salesNavReaderSession.ts), the only launch site.
 */

/** @deprecated A raw page is REFUSED (no isolated world): kept only so a caller that passes one fails closed. */
export interface ReaderPage {
  goto(url: string, opts?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>;
  url(): string;
  evaluate(expression: string): Promise<unknown>;
  isClosed?(): boolean;
}

export interface SalesNavReaderStop { readonly outcome: string; readonly code: string | null; readonly pageIndex: number }

export interface SalesNavPlaywrightReaderInput {
  /** The secure target (browserSecurity/secureBrowserContext) - required. */
  readonly target?: SecureBrowsingTarget;
  /** @deprecated refused: a raw page has no isolated world (RPA_ISOLATION_UNAVAILABLE). */
  readonly page?: ReaderPage;
  /** urn:li:fsd_profile:<id> of the run's member (the reader refuses a page logged in as anyone else). */
  readonly actingMemberUrn: string;
  readonly urlKind: 'lead_list' | 'search';
  readonly navTimeoutMs?: number;
  readonly onStop?: (stop: SalesNavReaderStop) => void;
  /** Tests only: the reader source (default: lib/salesnav from disk). */
  readonly readerScript?: () => string | null;
  /** Tests only: the clock a stated Retry-After in seconds is added to. */
  readonly now?: () => number;
}

/** A stated wait is honoured up to this far ahead (a larger one is clamped, never ignored). */
export const MAX_STATED_RETRY_AFTER_MS = 7 * 24 * 60 * 60_000;

/**
 * PURE (C2, the idea of R4 salesNavPageState.statedRetryAfter): a Retry-After the site STATED - delta seconds or an
 * HTTP date - as an ISO time, else null. Never invents a wait; a past date or garbage is null; clamped to 7 days.
 */
export function statedRetryAfter(header: string | null | undefined, nowMs: number): string | null {
  if (typeof header !== 'string') return null;
  const v = header.trim();
  if (!v) return null;
  let at: number;
  if (/^\d{1,10}$/.test(v)) at = nowMs + Number(v) * 1000;
  else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) at = Date.parse(v);
  else return null;
  if (!Number.isFinite(at) || at <= nowMs) return null;
  return new Date(Math.min(at, nowMs + MAX_STATED_RETRY_AFTER_MS)).toISOString();
}

type ReadOut = Awaited<ReturnType<EngineReadPage>>;
const closeStop = (status: string, code: string, notAttempted = false): EngineStopReport =>
  ({ engineStop: 'close', status, code, retryAfterAt: null, ...(notAttempted ? { pageDisposition: 'not_attempted' as const } : {}) });

/** The extension's auth_expired code from the page the reader ended on: a /checkpoint path is 'checkpoint'. */
function authExpiredCode(finalUrl: string): 'checkpoint' | 'logged_out' {
  let p = '';
  try { p = new URL(String(finalUrl)).pathname; } catch { /* logged_out */ }
  return /^\/checkpoint(\/|$)/i.test(p) ? 'checkpoint' : 'logged_out';
}

const unknownPage = (finalUrl: string | null, code: string, readerVersion: string | null): ReadOut => ({
  finalUrl, outcome: 'unknown', unknownCode: code, hasNextPage: null, listTotal: null, leads: [], readerVersion,
});

/** PURE: a VALIDATED reader result -> the /pages input or the engine stop (the extension's mapping, header). */
export function validatedToPage(
  v: ValidatedReaderResult, finalUrl: string, pageIndex: number, onStop?: (s: SalesNavReaderStop) => void,
): ReadOut {
  if (v.kind === 'read') {
    return { finalUrl, outcome: 'ok', hasNextPage: v.hasNextPage, listTotal: v.listTotal, leads: [...v.leads], readerVersion: v.readerVersion };
  }
  if (v.kind === 'unknown') return unknownPage(finalUrl, v.unknownCode, v.readerVersion);
  if (v.kind === 'reader_failed') {
    onStop?.({ outcome: 'failed', code: 'internal_error', pageIndex });
    return closeStop('failed', 'internal_error');
  }
  onStop?.({ outcome: v.outcome, code: v.code, pageIndex });
  if (v.outcome === 'auth_expired') return { engineStop: 'pause', status: 'auth_expired', code: authExpiredCode(finalUrl) };
  if (v.outcome === 'rate_limited') return closeStop('rate_limited', 'site_rate_limit');
  return closeStop('refused', v.code === 'MEMBER_MISMATCH' ? 'member_mismatch' : 'url_not_allowed');
}

/**
 * PURE: the reader's result OBJECT -> the /pages input or the stop, through the strict validator (kept for callers
 * and tests that hold an already-parsed result; the worker itself validates the isolated world's JSON string).
 */
export function readerResultToPage(
  r: unknown, finalUrl: string, pageIndex: number, onStop?: (s: SalesNavReaderStop) => void,
  ctx: { maxLeads: number } = { maxLeads: 25 },
): ReadOut {
  return validatedToPage(validateReaderResultValue(r, { maxLeads: ctx.maxLeads, pageIndex }), finalUrl, pageIndex, onStop);
}

/**
 * The EngineReadPage for driveRunUnderLease, or a refusal BEFORE any run is driven (no reservation consumed): the
 * reader script is not available, or there is no secure target (a raw page is never evaluated).
 */
export function createSalesNavPlaywrightReader(input: SalesNavPlaywrightReaderInput):
  | { readonly ok: true; readonly readPage: EngineReadPage }
  | { readonly ok: false; readonly code: 'RPA_SALESNAV_READER_MISSING' | 'RPA_ISOLATION_UNAVAILABLE' } {
  const script = (input.readerScript ?? loadSalesNavReaderScript)();
  if (!script) return { ok: false, code: 'RPA_SALESNAV_READER_MISSING' };
  const target = input.target;
  if (!target || typeof target.navigate !== 'function' || !target.evaluator || typeof target.evaluator.evaluateJson !== 'function') {
    return { ok: false, code: 'RPA_ISOLATION_UNAVAILABLE' };
  }
  const readPage: EngineReadPage = async (cmd: EnginePageCommand) => {
    // 1. the browser page is gone before we did anything: an engine stop, never a page outcome
    let closed = false;
    try { closed = target.isClosed() === true; } catch { closed = true; }
    if (closed) throw new EngineNotAttemptedError('engine_offline');
    // 2. never navigate to anything but an allowed, positioned Sales Navigator page
    if (!parseSalesNavUrl(cmd.pageUrl).ok || !isCommandedPage(cmd.pageUrl, cmd.pageUrl, cmd.position)) {
      input.onStop?.({ outcome: 'refused', code: 'COMMAND_NOT_ALLOWED', pageIndex: cmd.pageIndex });
      return closeStop('refused', 'url_not_allowed', true);
    }
    // 3. navigate (secure target) and check every hop
    const nav = await target.navigate(cmd.pageUrl, input.navTimeoutMs ?? 30_000);
    const verdict = navigationVerdict('salesnav_read', nav);
    if (verdict.verdict === 'off_allowlist') {
      input.onStop?.({ outcome: 'refused', code: 'OFF_ALLOWLIST_REDIRECT', pageIndex: cmd.pageIndex });
      return closeStop('refused', 'url_not_allowed');
    }
    // C2: LinkedIn answered the page itself with HTTP 429 - an honest rate limit (was: unknown/page_unconfirmed, which
    // lost the cause and the stated wait). Only a LOADED main document on the allow-list (checked above) gets here.
    if (verdict.verdict === 'failed' && nav.kind === 'loaded' && nav.status === 429) {
      input.onStop?.({ outcome: 'rate_limited', code: 'HTTP_429', pageIndex: cmd.pageIndex });
      return { ...closeStop('rate_limited', 'site_rate_limit'), retryAfterAt: statedRetryAfter(nav.retryAfterHeader, (input.now ?? Date.now)()) };
    }
    if (verdict.verdict !== 'ok') return unknownPage(nav.networkUrl, 'page_unconfirmed', null);
    const finalUrl = verdict.finalUrl;
    // 4. THE reader in a fresh isolated world, bounded
    const params = {
      page_url: cmd.pageUrl, page_index: cmd.pageIndex, url_kind: input.urlKind, max_leads: cmd.maxLeads,
      position: cmd.position, acting_member_urn: input.actingMemberUrn,
    };
    const call = `{ r: R.readSalesNavPage(document, location.href, ${JSON.stringify(params)}), m: R.readMemberUrn(document) }`;
    const res = await target.evaluator.evaluateJson(readerExpression(script, call));
    if (res.ok === false) return unknownPage(finalUrl, 'page_unconfirmed', null);
    // 5. validate (envelope) and map
    // the member from the SERVER's bytes of this navigation (trusted); the DOM's `m` can only refuse (review MEDIUM 2)
    const serverMember = nav.serverBytes ? memberFromServerBytes(nav.serverBytes, () => script) : null;
    const v = validateWorkerReadJson(res.json, {
      maxLeads: cmd.maxLeads, pageIndex: cmd.pageIndex, actingMemberUrn: input.actingMemberUrn, serverMember,
    });
    return validatedToPage(v, finalUrl, cmd.pageIndex, input.onStop);
  };
  return { ok: true, readPage };
}
