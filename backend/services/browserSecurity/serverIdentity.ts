import vm from 'vm';
import { loadSalesNavReaderScript } from '../rpaWorker/salesNavReaderScript';

/**
 * Agent E (security review MEDIUM 2): the logged-in member read from the SERVER'S BYTES, in Node - never from the DOM.
 *
 * The DOM is page-controlled: a page script can rewrite LinkedIn's `<code>` bootstrap before any reader (isolated
 * world or not) looks at it. The bytes LinkedIn's server sent - the main document's response body, and the body of a
 * voyager "me" API response captured with page.on('response') - cannot be changed by a page script. So:
 *
 *   serverMember   THE reader's own rule (lib/salesnav/salesNavPageReader.js readMemberUrn: exactly ONE
 *                  urn:li:fsd_profile on a voyager "Me" record) applied in Node to the `<code>` blocks of the document
 *                  body and to each captured "me" JSON body. The reader script is run in a vm context with NO page
 *                  and NO DOM - it only gets a minimal document whose querySelectorAll('code') returns those texts.
 *                  Only the `<code>` extraction + HTML entity decoding is new code; the rule is the reader's.
 *   reconcile      the trusted source is the server; a DOM-derived member is UNTRUSTED and can only refuse:
 *                    server null                    -> unreadable (a DOM member alone is never accepted)
 *                    server X, DOM null or DOM X    -> X
 *                    server X, DOM Y (Y != X)       -> unreadable (the page rewrote its identity)
 */

export const SERVER_BYTES_MAX_CHARS = 8_000_000;
const CODE_BLOCKS_MAX = 2_000;
/**
 * re-review LOW 4: the identity work is bounded BEFORE parsing and in time:
 *   - a text is a candidate only if it is <= 2,000,000 chars (the reader's own per-block cap) AND mentions
 *     'fsd_profile' (the reader's own pre-filter) - checked here, before any JSON.parse;
 *   - at most IDENTITY_TOTAL_MAX_CHARS of candidate text in total (the rest is ignored: fail toward "no identity");
 *   - the reader's readMemberUrn runs INSIDE the vm with a timeout (IDENTITY_EVAL_TIMEOUT_MS): a pathological body
 *     can cost at most that much CPU, and a timeout is "no identity" (unreadable), never a member.
 */
export const IDENTITY_BLOCK_MAX_CHARS = 2_000_000;
export const IDENTITY_TOTAL_MAX_CHARS = 4_000_000;
export const IDENTITY_EVAL_TIMEOUT_MS = 1_000;

export interface ServerIdentityBytes {
  /** The main document's response body (text), or null when it could not be read. */
  readonly documentHtml: string | null;
  /** Bodies of voyager "me" responses captured during the navigation. */
  readonly meJson: readonly string[];
  /** True when a body read FAILED (transport), as opposed to a page that simply carries no identity. */
  readonly readFailed?: boolean;
}

const ENTITY: Readonly<Record<string, string>> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", '#39': "'" };

/** Decode the HTML entities LinkedIn uses in its `<code>` bootstrap (named + numeric). Pure. */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z0-9]{2,8});/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) { const n = parseInt(k.slice(2), 16); return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
    if (k.startsWith('#')) { const n = parseInt(k.slice(1), 10); return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
    return ENTITY[k] ?? m;
  });
}

/** The text of every `<code>` element in raw HTML (no script runs, nothing is fetched). Pure. */
export function codeBlocksOf(html: string): string[] {
  if (typeof html !== 'string' || !html || html.length > SERVER_BYTES_MAX_CHARS) return [];
  const out: string[] = [];
  const re = /<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < CODE_BLOCKS_MAX) out.push(decodeHtmlEntities(m[1]));
  return out;
}

type Reader = { readMemberUrn: (doc: unknown) => string | null };
let cached: { src: string; reader: Reader; sandbox: Record<string, unknown> } | null = null;

/** THE reader, loaded into a vm context with no page: only its pure functions are used. */
function readerOf(readerScript: () => string | null): Reader | null {
  const src = readerScript();
  if (!src) return null;
  if (cached && cached.src === src) return cached.reader;
  try {
    const sandbox: Record<string, unknown> = {};
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { timeout: 2_000 });
    const r = sandbox.omnivyraSalesNavReader as Reader | undefined;
    if (!r || typeof r.readMemberUrn !== 'function') return null;
    cached = { src, reader: r, sandbox };
    return r;
  } catch {
    return null;
  }
}

/** The member the SERVER's bytes name (THE reader's rule), or null. Never throws. */
export function memberFromServerBytes(
  bytes: ServerIdentityBytes | null | undefined, readerScript: () => string | null = loadSalesNavReaderScript,
): string | null {
  if (!bytes) return null;
  const reader = readerOf(readerScript);
  if (!reader) return null;
  const all = [
    ...(typeof bytes.documentHtml === 'string' ? codeBlocksOf(bytes.documentHtml) : []),
    ...(Array.isArray(bytes.meJson) ? bytes.meJson.filter((t) => typeof t === 'string') : []),
  ];
  // bounded BEFORE parsing (re-review LOW 4)
  const texts: string[] = [];
  let total = 0;
  for (const t of all) {
    if (t.length > IDENTITY_BLOCK_MAX_CHARS || !t.includes('fsd_profile')) continue;
    if (total + t.length > IDENTITY_TOTAL_MAX_CHARS) break;
    total += t.length;
    texts.push(t);
  }
  if (texts.length === 0) return null;
  const sandbox = cached?.sandbox;
  if (!sandbox) return null;
  sandbox.__omnivyraIdentityTexts = texts;
  try {
    // the reader's rule runs INSIDE the vm, under a CPU timeout
    const v = vm.runInContext(
      "omnivyraSalesNavReader.readMemberUrn({ querySelectorAll: function (s) { return s === 'code' ? __omnivyraIdentityTexts.map(function (t) { return { textContent: t }; }) : []; } })",
      sandbox, { timeout: IDENTITY_EVAL_TIMEOUT_MS },
    );
    return typeof v === 'string' ? v : null;
  } catch {
    return null;                                              // a timeout or any error: no identity (fail closed)
  } finally {
    delete sandbox.__omnivyraIdentityTexts;
  }
}

/** The trusted member: the server's, refused when the DOM-derived (untrusted) one disagrees. */
export function reconcileMember(serverMember: string | null, domMember: string | null):
  { readonly member: string | null; readonly conflict: boolean } {
  if (!serverMember) return { member: null, conflict: false };
  if (domMember && domMember !== serverMember) return { member: null, conflict: true };
  return { member: serverMember, conflict: false };
}
