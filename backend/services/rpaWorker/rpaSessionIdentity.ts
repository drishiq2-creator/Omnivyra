import { canonicalMemberId } from '../salesNav/contract';
import { loadSalesNavReaderScript, readerExpression } from './salesNavReaderScript';
import { RPA_LINKEDIN_PLATFORM } from './rpaProviderAccountResolver';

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

type EvaluatingPage = { evaluate: (expression: string) => Promise<unknown> };

/** Read the page's identity signal. Never throws; never interacts with the page. */
export async function observeRpaPageIdentity(
  platform: string, page: EvaluatingPage, readerScript: () => string | null = loadSalesNavReaderScript,
): Promise<RpaPageIdentitySignal> {
  const p = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  if (p !== RPA_LINKEDIN_PLATFORM) return { kind: 'none' };
  const script = readerScript();
  if (!script || !page || typeof page.evaluate !== 'function') return { kind: 'linkedin_member', memberUrn: null };
  try {
    const v = await page.evaluate(readerExpression(script, 'R.readMemberUrn(document)'));
    return { kind: 'linkedin_member', memberUrn: typeof v === 'string' ? v : null };
  } catch {
    return { kind: 'linkedin_member', memberUrn: null };
  }
}

/** observe + check, for the runner. */
export async function verifyRpaSessionIdentity(
  platform: string, boundProviderAccountId: string, page: EvaluatingPage,
): Promise<RpaIdentityVerdict> {
  if (!RPA_IDENTITY_PROBED_PLATFORMS.has(String(platform ?? '').trim().toLowerCase())) return UNVERIFIABLE;
  return checkRpaSessionAccountIdentity(platform, boundProviderAccountId, await observeRpaPageIdentity(platform, page));
}
