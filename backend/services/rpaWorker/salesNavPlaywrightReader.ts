import { EngineNotAttemptedError, type EnginePageCommand, type EngineReadPage, type EngineStopReport } from '../salesNav/loop';
import { loadSalesNavReaderScript, readerExpression } from './salesNavReaderScript';

/**
 * Workstream B: the Playwright worker's Sales Navigator PAGE READ for the in-process driver
 * (salesNav/loop.ts driveRunUnderLease). It is the extension's read step, server-side:
 *
 *   navigate the worker's page to the COMMANDED page URL (never anything else) -> evaluate THE ONE reader
 *   (lib/salesnav/salesNavPageReader.js, the same bytes the extension vendors) on the loaded document with the
 *   command's parameters -> map the reader's result to the /pages input EXACTLY as the extension does
 *   (C:/omnivyra-extension background/li15Worker.js snOutcomeCall + the /pages body):
 *     read     -> outcome 'ok', hasNextPage / listTotal only when well-formed, the reader's leads, reader_version;
 *     unknown  -> outcome 'unknown' + the extension's code map (PAGE_POSITION_MISMATCH -> page_position_mismatch,
 *                 PAGE_NOT_RECOGNISED -> structure_unrecognised, else page_unconfirmed), no leads;
 *     auth_expired / rate_limited / refused / a reader failure
 *              -> Agent E (2026-11-28): the SAME stop the extension sends on /pause or /close (snOutcomeCall), returned
 *                 to the driver as an EngineStopReport (loop.ts), which reports it through reportPause / reportClose
 *                 under the drive's lease: auth_expired -> pause (checkpoint | logged_out from the final URL);
 *                 rate_limited -> close site_rate_limit; refused -> close member_mismatch | url_not_allowed; a reader
 *                 failure -> close failed/internal_error. The page WAS navigated, so no 'not_attempted' disposition: the
 *                 reserved page is recorded uncertain (fail safe), exactly as for the extension. Nothing is ingested.
 *                 Also reported through `onStop`.
 *     the page is already closed before navigating -> EngineNotAttemptedError (the driver pauses the run
 *                 paused_engine_unavailable/engine_offline, not attempted - resumable).
 *
 * Nothing on the page is clicked, typed or submitted; the page is only navigated to the commanded URL and read.
 * The browser page comes from the caller (launched through browserRuntime/browserLauncher with a restored, verified
 * session) - this module never launches, never restores and never logs page content.
 */

/** The page surface used (a structural subset of Playwright's Page). */
export interface ReaderPage {
  goto(url: string, opts?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>;
  url(): string;
  evaluate(expression: string): Promise<unknown>;
  /** Playwright's Page.isClosed (optional in doubles): a closed page is an engine stop BEFORE navigation. */
  isClosed?(): boolean;
}

export interface SalesNavReaderStop { readonly outcome: string; readonly code: string | null; readonly pageIndex: number }

export interface SalesNavPlaywrightReaderInput {
  readonly page: ReaderPage;
  /** urn:li:fsd_profile:<id> of the run's member (the reader refuses a page logged in as anyone else). */
  readonly actingMemberUrn: string;
  readonly urlKind: 'lead_list' | 'search';
  readonly navTimeoutMs?: number;
  readonly onStop?: (stop: SalesNavReaderStop) => void;
  /** Tests only: the reader source (default: lib/salesnav from disk). */
  readonly readerScript?: () => string | null;
}

const UNKNOWN_CODE: Record<string, string> = {
  PAGE_POSITION_MISMATCH: 'page_position_mismatch',
  PAGE_NOT_RECOGNISED: 'structure_unrecognised',
  RENDER_TIMEOUT: 'page_unconfirmed',
};

type ReaderResult = {
  ok?: unknown; outcome?: unknown; outcome_code?: unknown; leads?: unknown;
  has_next_page?: unknown; list_total?: unknown; reader_version?: unknown;
};

const closeStop = (status: string, code: string): EngineStopReport => ({ engineStop: 'close', status, code, retryAfterAt: null });

/** The extension's auth_expired code from the page the reader ended on: a /checkpoint path is 'checkpoint'. */
function authExpiredCode(finalUrl: string): 'checkpoint' | 'logged_out' {
  let p = '';
  try { p = new URL(String(finalUrl)).pathname; } catch { /* logged_out */ }
  return /^\/checkpoint(\/|$)/i.test(p) ? 'checkpoint' : 'logged_out';
}

/** PURE: the reader's result -> the /pages input or the engine stop, mirroring the extension's mapping (header). */
export function readerResultToPage(
  r: ReaderResult | null | undefined, finalUrl: string, pageIndex: number, onStop?: (s: SalesNavReaderStop) => void,
): Awaited<ReturnType<EngineReadPage>> {
  const readerVersion = r && typeof r.reader_version === 'string' ? r.reader_version : null;
  const unknown = (code: string) => ({
    finalUrl, outcome: 'unknown', unknownCode: code, hasNextPage: null, listTotal: null, leads: [], readerVersion,
  });
  if (!r || r.ok !== true) {
    onStop?.({ outcome: 'failed', code: 'internal_error', pageIndex });
    return closeStop('failed', 'internal_error');
  }
  if (r.outcome === 'read') {
    return {
      finalUrl, outcome: 'ok',
      hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
      listTotal: Number.isSafeInteger(r.list_total) ? r.list_total : null,
      leads: Array.isArray(r.leads) ? r.leads : [],
      readerVersion,
    };
  }
  if (r.outcome === 'unknown') return unknown(UNKNOWN_CODE[String(r.outcome_code)] ?? 'page_unconfirmed');
  onStop?.({ outcome: String(r.outcome), code: typeof r.outcome_code === 'string' ? r.outcome_code : null, pageIndex });
  if (r.outcome === 'auth_expired') return { engineStop: 'pause', status: 'auth_expired', code: authExpiredCode(finalUrl) };
  if (r.outcome === 'rate_limited') return closeStop('rate_limited', 'site_rate_limit');
  if (r.outcome === 'refused') return closeStop('refused', r.outcome_code === 'MEMBER_MISMATCH' ? 'member_mismatch' : 'url_not_allowed');
  return unknown('page_unconfirmed');                    // an outcome the reader does not define: fail closed, unknown
}

/**
 * The EngineReadPage for driveRunUnderLease, or a refusal when the reader script is not available (the worker image
 * ships lib/salesnav since Agent E's Dockerfile.worker COPY - see salesNavReaderScript.ts; a local tree without it still
 * refuses): refused BEFORE any run is driven, so no reservation is ever consumed for a page this worker cannot read.
 */
export function createSalesNavPlaywrightReader(input: SalesNavPlaywrightReaderInput):
  { readonly ok: true; readonly readPage: EngineReadPage } | { readonly ok: false; readonly code: 'RPA_SALESNAV_READER_MISSING' } {
  const script = (input.readerScript ?? loadSalesNavReaderScript)();
  if (!script) return { ok: false, code: 'RPA_SALESNAV_READER_MISSING' };
  const readPage: EngineReadPage = async (cmd: EnginePageCommand) => {
    // the browser page is gone before we navigated: an engine stop, never a page outcome (nothing was opened)
    let closed = false;
    try { closed = input.page.isClosed?.() === true; } catch { closed = true; }
    if (closed) throw new EngineNotAttemptedError('engine_offline');
    await input.page.goto(cmd.pageUrl, { waitUntil: 'domcontentloaded', timeout: input.navTimeoutMs ?? 30_000 });
    const finalUrl = input.page.url();
    const params = {
      page_url: cmd.pageUrl, page_index: cmd.pageIndex, url_kind: input.urlKind, max_leads: cmd.maxLeads,
      position: cmd.position, acting_member_urn: input.actingMemberUrn,
    };
    const r = await input.page.evaluate(
      readerExpression(script, `R.readSalesNavPage(document, location.href, ${JSON.stringify(params)})`),
    ) as ReaderResult | null;
    return readerResultToPage(r, finalUrl, cmd.pageIndex, input.onStop);
  };
  return { ok: true, readPage };
}
