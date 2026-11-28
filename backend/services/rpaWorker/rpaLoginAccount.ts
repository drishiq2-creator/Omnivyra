import { activeExtensionBinding, type ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import { canonicalMemberId } from '../salesNav/contract';
import { RPA_LINKEDIN_PLATFORM } from './rpaProviderAccountResolver';

/**
 * Workstream B, SESSION-STORE-ACTIVATION prerequisite 1 (route side): WHICH provider account a captured login is saved
 * under (/api/rpa/auth/save-session and /complete). The client's `provider_account_id` is a CLAIM; where the server
 * has its own source of the account, the server's account is used and a differing claim is refused:
 *
 *   linkedin  the user's bound LinkedIn member (THE binding port, salesNav/memberBinding.ts). No binding -> refused
 *             (the user binds the member first); a claim naming another member -> refused; the claim may be omitted.
 *             The session is saved under the canonical member id, the same id the worker resolves for a task
 *             (rpaProviderAccountResolver) and the id the worker verifies on the page (rpaSessionIdentity).
 *   others    NO server-side source exists yet: the claim is used as given, and `serverVerified` is false. That is the
 *             remaining activation gap for those platforms (the worker additionally refuses to use any restored
 *             session for them: rpaSessionIdentity answers 'unverifiable').
 *
 * What this still cannot prove without a real login (owner-run): that the CAPTURED cookies are the bound member's
 * (the capture is not opened here). The worker proves that on first use - the page's logged-in member must equal
 * the bound account, else the session is wiped (rpaPlaywrightRunner + rpaSessionIdentity).
 */

export type RpaLoginAccountRefusal =
  | 'RPA_LOGIN_ACCOUNT_REQUIRED'
  | 'RPA_LOGIN_ACCOUNT_UNBOUND'
  | 'RPA_LOGIN_ACCOUNT_CLAIM_MISMATCH'
  | 'RPA_LOGIN_ACCOUNT_UNREADABLE';

export const RPA_LOGIN_ACCOUNT_HTTP_STATUS: Record<RpaLoginAccountRefusal, number> = {
  RPA_LOGIN_ACCOUNT_REQUIRED: 400,
  RPA_LOGIN_ACCOUNT_UNBOUND: 409,
  RPA_LOGIN_ACCOUNT_CLAIM_MISMATCH: 409,
  RPA_LOGIN_ACCOUNT_UNREADABLE: 503,
};

export type RpaLoginAccount =
  | { readonly ok: true; readonly providerAccountId: string; readonly serverVerified: boolean }
  | { readonly ok: false; readonly code: RpaLoginAccountRefusal };

export async function resolveLoginProviderAccount(
  input: { organizationId: string; platform: string; userId: string | null | undefined; claimed: unknown },
  deps: { binding?: ExtensionMemberBindingPort } = {},
): Promise<RpaLoginAccount> {
  const claimed = typeof input.claimed === 'string' && input.claimed.trim() ? input.claimed.trim() : null;
  const platform = String(input.platform ?? '').trim().toLowerCase();
  if (platform !== RPA_LINKEDIN_PLATFORM) {
    return claimed ? { ok: true, providerAccountId: claimed, serverVerified: false } : { ok: false, code: 'RPA_LOGIN_ACCOUNT_REQUIRED' };
  }
  const user = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;
  if (!user) return { ok: false, code: 'RPA_LOGIN_ACCOUNT_UNBOUND' };
  let member: string | null | 'unreadable';
  try {
    member = await (deps.binding ?? activeExtensionBinding).memberFor(input.organizationId, user);
  } catch {
    return { ok: false, code: 'RPA_LOGIN_ACCOUNT_UNREADABLE' };
  }
  if (member === 'unreadable') return { ok: false, code: 'RPA_LOGIN_ACCOUNT_UNREADABLE' };
  const server = canonicalMemberId(member);
  if (!server) return { ok: false, code: 'RPA_LOGIN_ACCOUNT_UNBOUND' };
  if (claimed !== null && canonicalMemberId(claimed) !== server) return { ok: false, code: 'RPA_LOGIN_ACCOUNT_CLAIM_MISMATCH' };
  return { ok: true, providerAccountId: server, serverVerified: true };
}
