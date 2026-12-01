import { canonicalMemberId } from '../salesNav/contract';
import { loadSalesNavReaderScript, readerExpression } from './salesNavReaderScript';
import { RPA_LINKEDIN_PLATFORM } from './rpaProviderAccountResolver';
import { detectLoginWall } from './rpaLoginWall';
import type { IsolatedEvalResult } from '../browserSecurity/isolatedPageEval';
import { parseUntrustedJson } from '../browserSecurity/pageReadResult';
import { isAllowedNavigation, type BrowsingPurpose } from '../browserSecurity/navigationPolicy';
import { navigationVerdict, type SecureBrowsingTarget } from '../browserSecurity/secureBrowserContext';
import { memberFromServerBytes, reconcileMember } from '../browserSecurity/serverIdentity';

/**
 * Workstream B, SESSION-STORE-ACTIVATION prerequisite 1 (worker side): before a RESTORED session is used, the account
 * that is actually logged in on the page must be the provider account the session is bound to. A session row bound
 * to account A that in fact logs in as account B (a capture of the wrong browser profile, a client lying about the
 * account at save time) must never act as A.
 *
 *   observe  read the page's own identity signal (platform-specific; the page is never interacted with)
 *   check    PURE comparison of that signal with the bound account
 *
 * Verdicts:
 *   match          the page's logged-in account IS the bound account -> the run may continue;
 *   mismatch       a DIFFERENT account is logged in -> the stored session is wiped (fenced, reauth_required,
 *                  'account_mismatch') and the task refused RPA_SESSION_ACCOUNT_MISMATCH;
 *   unreadable     the page shows no single identity -> refused RPA_SESSION_IDENTITY_UNREADABLE, nothing wiped (a
 *                  missing signal proves no mismatch);
 *   unverifiable   no identity probe exists for the platform -> refused RPA_SESSION_IDENTITY_UNVERIFIABLE. Fail closed:
 *                  a platform without a probe cannot run a restored session at all.
 *
 * LinkedIn's signal is the reader's own rule (salesNavPageReader.readMemberUrn: exactly ONE urn:li:fsd_profile on a
 * voyager "Me" bootstrap record), evaluated in the page from the ONE reader script - never a second parser. That
 * markup is UNVERIFIED against a live LinkedIn page (the reader's data-x-- fixtures are synthetic): the first real
 * login after activation must confirm it (owner-run, activation prerequisite 9).
 */

export type RpaIdentityVerdict =
  | { readonly verdict: 'match' }
  | { readonly verdict: 'mismatch'; readonly code: 'RPA_SESSION_ACCOUNT_MISMATCH' }
  | { readonly verdict: 'unreadable'; readonly code: 'RPA_SESSION_IDENTITY_UNREADABLE' }
  | { readonly verdict: 'unverifiable'; readonly code: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' };

/** What the page said about who is logged in (never a secret: a public member id or nothing). */
export type RpaPageIdentitySignal =
  | { readonly kind: 'linkedin_member'; readonly memberUrn: string | null }
  | { readonly kind: 'none' };

const MATCH: RpaIdentityVerdict = { verdict: 'match' };
const MISMATCH: RpaIdentityVerdict = { verdict: 'mismatch', code: 'RPA_SESSION_ACCOUNT_MISMATCH' };
const UNREADABLE: RpaIdentityVerdict = { verdict: 'unreadable', code: 'RPA_SESSION_IDENTITY_UNREADABLE' };
const UNVERIFIABLE: RpaIdentityVerdict = { verdict: 'unverifiable', code: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' };

/** Platforms with an identity probe. Every other platform is unverifiable (fail closed). */
export const RPA_IDENTITY_PROBED_PLATFORMS: ReadonlySet<string> = new Set([RPA_LINKEDIN_PLATFORM]);

/** PURE: does the page's identity signal name exactly the bound provider account? */
export function checkRpaSessionAccountIdentity(
  platform: string, boundProviderAccountId: string, signal: RpaPageIdentitySignal,
): RpaIdentityVerdict {
  const p = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  if (!RPA_IDENTITY_PROBED_PLATFORMS.has(p)) return UNVERIFIABLE;
  if (p === RPA_LINKEDIN_PLATFORM) {
    if (signal.kind !== 'linkedin_member' || !signal.memberUrn) return UNREADABLE;
    const observed = canonicalMemberId(signal.memberUrn);
    if (!observed) return UNREADABLE;
    const bound = canonicalMemberId(boundProviderAccountId);
    // a bound id that is not a member id can never be proven to be the logged-in member
    if (!bound) return MISMATCH;
    return observed === bound ? MATCH : MISMATCH;
  }
  return UNVERIFIABLE;
}

/** What the identity read needs: the isolated-world evaluator (browserSecurity/isolatedPageEval). */
type IdentityEvaluator = { evaluateJson: (expression: string) => Promise<IsolatedEvalResult> };

/**
 * Read the page's identity signal - in a CDP ISOLATED WORLD only (Agent E: a main-world read could be forged by page
 * scripts). Never throws; never interacts with the page. No evaluator, a failed / oversized / malformed result -> no
 * member (unreadable).
 */
export async function observeRpaPageIdentity(
  platform: string, evaluator: IdentityEvaluator | null | undefined, readerScript: () => string | null = loadSalesNavReaderScript,
): Promise<RpaPageIdentitySignal> {
  const p = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  if (p !== RPA_LINKEDIN_PLATFORM) return { kind: 'none' };
  const script = readerScript();
  if (!script || !evaluator || typeof evaluator.evaluateJson !== 'function') return { kind: 'linkedin_member', memberUrn: null };
  try {
    const res = await evaluator.evaluateJson(readerExpression(script, 'R.readMemberUrn(document)'));
    if (res.ok === false) return { kind: 'linkedin_member', memberUrn: null };
    const parsed = parseUntrustedJson(res.json, 1_024);
    const v = parsed.ok ? parsed.value : null;
    return { kind: 'linkedin_member', memberUrn: typeof v === 'string' && v.length <= 200 ? v : null };
  } catch {
    return { kind: 'linkedin_member', memberUrn: null };
  }
}

/** observe + check. */
export async function verifyRpaSessionIdentity(
  platform: string, boundProviderAccountId: string, evaluator: IdentityEvaluator | null | undefined,
  readerScript: () => string | null = loadSalesNavReaderScript,
): Promise<RpaIdentityVerdict> {
  if (!RPA_IDENTITY_PROBED_PLATFORMS.has(String(platform ?? '').trim().toLowerCase())) return UNVERIFIABLE;
  return checkRpaSessionAccountIdentity(platform, boundProviderAccountId, await observeRpaPageIdentity(platform, evaluator, readerScript));
}

export type NeutralIdentityOutcome =
  | RpaIdentityVerdict
  | { readonly verdict: 'login_wall'; readonly code: 'RPA_SESSION_LOGIN_WALL' }
  | { readonly verdict: 'navigation_refused'; readonly code: 'RPA_IDENTITY_PAGE_NOT_ALLOWED' }
  | { readonly verdict: 'navigation_failed'; readonly code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' };

/**
 * Agent E (5th review finding 3; register E-Q3): verify WHO is logged in on a NEUTRAL page of the provider - never on
 * the target. One navigation to `identityPage` (RPA_IDENTITY_PAGE / SALESNAV_IDENTITY_PAGE), every hop checked
 * against the purpose's navigation allow-list, a login wall detected from the final URL, then the identity read in
 * an isolated world. The TARGET is never requested here; only a 'match' lets the caller go on to it.
 */
export async function verifyIdentityOnNeutralPage(
  target: SecureBrowsingTarget, input: {
    readonly platform: string; readonly boundProviderAccountId: string; readonly purpose: BrowsingPurpose;
    readonly identityPage: string; readonly navTimeoutMs?: number; readonly readerScript?: () => string | null;
  },
): Promise<NeutralIdentityOutcome> {
  if (!RPA_IDENTITY_PROBED_PLATFORMS.has(String(input.platform ?? '').trim().toLowerCase())) return UNVERIFIABLE;
  if (!isAllowedNavigation(input.purpose, input.identityPage)) return { verdict: 'navigation_refused', code: 'RPA_IDENTITY_PAGE_NOT_ALLOWED' };
  const nav = await target.navigate(input.identityPage, input.navTimeoutMs ?? 30_000);
  const v = navigationVerdict(input.purpose, nav);
  if (v.verdict === 'off_allowlist') return { verdict: 'navigation_refused', code: 'RPA_IDENTITY_PAGE_NOT_ALLOWED' };
  const landed = nav.networkUrl ?? nav.pageUrl;
  if (detectLoginWall(input.platform, { url: landed }).loginWall || detectLoginWall(input.platform, { url: nav.pageUrl }).loginWall) {
    return { verdict: 'login_wall', code: 'RPA_SESSION_LOGIN_WALL' };
  }
  // review LOW 9: a TRANSPORT failure on the neutral page (no response, HTTP >= 400, a URL that changed under us, or a
  // body that could not be read) is navigation_failed - retryable, the target was never visited. An identity that
  // was READ and is wrong / absent stays terminal (mismatch / unreadable).
  if (v.verdict !== 'ok') return { verdict: 'navigation_failed', code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' };
  if (nav.serverBytes?.readFailed === true) return { verdict: 'navigation_failed', code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' };
  // Agent E (review MEDIUM 2): the member is read from the SERVER's bytes (document body / voyager "me" responses) in
  // Node; the DOM-derived member (isolated world) is untrusted and can only refuse: missing server identity or a DOM
  // member that disagrees with it -> unreadable.
  const readerScript = input.readerScript ?? loadSalesNavReaderScript;
  const serverMember = memberFromServerBytes(nav.serverBytes, readerScript);
  const dom = await observeRpaPageIdentity(input.platform, target.evaluator, readerScript);
  const domMember = dom.kind === 'linkedin_member' ? dom.memberUrn : null;
  // re-review LOW 1: the server naming ANOTHER account is a mismatch FIRST (-> the fenced wipe), before any DOM
  // reconciliation - a forged DOM must never turn an account_mismatch wipe into a terminal unreadable with no wipe
  if (serverMember) {
    const serverVerdict = checkRpaSessionAccountIdentity(input.platform, input.boundProviderAccountId, { kind: 'linkedin_member', memberUrn: serverMember });
    if (serverVerdict.verdict === 'mismatch') return serverVerdict;
  }
  const { member } = reconcileMember(serverMember, domMember);
  return checkRpaSessionAccountIdentity(input.platform, input.boundProviderAccountId, { kind: 'linkedin_member', memberUrn: member });
}
