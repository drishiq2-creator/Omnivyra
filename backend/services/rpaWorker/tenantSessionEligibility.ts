import { ownedDbTable } from '../../db/writeOwner';
import type { TenantSessionEligibility } from '../automationControlPlane/salesNavEngineSelection';
import { canonicalMemberId } from '../salesNav/contract';
import { SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED } from './rpaLoginBlock';
import { RPA_LINKEDIN_PLATFORM } from './rpaProviderAccountResolver';
import { checkRpaSessionRow, type RpaSessionReauthReason } from './rpaSessionStore';

/**
 * Workstream B: THE Playwright implementation of the Control Plane's TenantSessionEligibility port
 * (automationControlPlane/salesNavEngineSelection.ts). "Is there a usable, TENANT-OWNED Playwright session for this
 * LinkedIn member?" - answered from the ONE session store (rpa_sessions, 20270315000010) with the SAME row test the
 * worker applies before it launches a browser (rpaSessionStore.checkRpaSessionRow: active, unexpired, a valid envelope
 * that decrypts under the key it names and is bound to exactly this organization + platform + provider account).
 *
 * Order (each step short-circuits):
 *   1. RPA login disabled (owner decision #17)       -> ineligible 'login_disabled', detail 'rpa_login_disabled'
 *      (the port's own reason since Agent E 2026-11-28; it was 'unavailable', which also meant "no source")
 *      C11 (2026-12-07): SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED is false - the server-browser sign-in is the one login path;
 *      only a session it sealed (purpose salesnav_read) can pass step 3 (an unscoped / action session: purpose_mismatch).
 *   2. the member id is not a canonical LinkedIn member -> 'no_session', detail 'member_invalid'
 *      P0-5: no run user (the Omnivyra user who owns the run) -> 'no_session', detail 'user_missing' (fail closed)
 *   3. the row for (organization, 'linkedin', member) - read by ALL THREE key columns (tenant match is the query, and
 *      checkRpaSessionRow re-checks the row's own columns):
 *        read error                                   -> 'unreadable'  (a failed read is never "no session")
 *        no row                                       -> 'no_session'
 *        P0-5: the row was bound by ANOTHER user, or its binder is unknown (bound_by_user_id null)
 *                                                     -> 'no_session', detail 'bound_by_other_user' (the session is
 *                                                        never lent to another user's run; checked before the row's
 *                                                        own validity, so nothing about it is reported)
 *        reauth_required / revoked / expired / undecryptable / bound elsewhere
 *                                                     -> 'session_invalid', detail = the store's reauth reason
 *   4. otherwise                                      -> eligible, sessionRef 'rpa_sessions:linkedin:<member>' (an
 *      opaque, non-secret reference; the session material never leaves the store here - it is decrypted only to
 *      prove it opens and is discarded).
 *
 * Eligibility is NOT execution: an eligible session is still verified on the page before use (rpaSessionIdentity),
 * and the run still needs the gates, the lease and a worker runtime.
 */

export type RpaSessionEligibilityAnswer =
  | { readonly eligible: true; readonly sessionRef: string }
  | {
      readonly eligible: false;
      readonly reason: 'login_disabled' | 'no_session' | 'session_invalid' | 'unreadable';
      /** Why, in the store's own vocabulary (never a secret). Extra to the port's shape; the port ignores it. */
      readonly detail: 'rpa_login_disabled' | 'member_invalid' | 'user_missing' | 'read_failed' | 'not_found'
        | 'bound_by_other_user' | RpaSessionReauthReason;
    };

export interface RpaTenantSessionEligibilityDeps {
  readonly table?: (name: string) => any;
  /** Tests only: the owner decision #17 block (default: the constant, true today). */
  readonly rpaLoginDisabled?: boolean;
  readonly nowMs?: () => number;
}

const ROW_COLUMNS = 'organization_id, platform, provider_account_id, session_state, encryption_key_id, expires_at, storage_state, bound_by_user_id';

export function rpaTenantSessionEligibility(deps: RpaTenantSessionEligibilityDeps = {}): {
  forMember(input: { organizationId: string; memberId: string; userId?: string | null }): Promise<RpaSessionEligibilityAnswer>;
} {
  return {
    async forMember(input) {
      if (deps.rpaLoginDisabled ?? SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED) return { eligible: false, reason: 'login_disabled', detail: 'rpa_login_disabled' };
      const org = typeof input?.organizationId === 'string' ? input.organizationId.trim() : '';
      const member = canonicalMemberId(input?.memberId);
      if (!org || !member) return { eligible: false, reason: 'no_session', detail: 'member_invalid' };
      // P0-5: the session must be the RUN USER's own login - an unknown run user is never eligible
      const user = typeof input?.userId === 'string' ? input.userId.trim() : '';
      if (!user) return { eligible: false, reason: 'no_session', detail: 'user_missing' };
      // C1: eligible only for a session sealed for Sales Navigator reads (an action session is purpose_mismatch)
      const key = { organizationId: org, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: member, purpose: 'salesnav_read' as const };
      let row: Record<string, unknown> | null;
      try {
        const { data, error } = await (deps.table ?? ownedDbTable)('rpa_sessions')
          .select(ROW_COLUMNS)
          .eq('organization_id', org)
          .eq('platform', RPA_LINKEDIN_PLATFORM)
          .eq('provider_account_id', member)
          .maybeSingle();
        if (error) return { eligible: false, reason: 'unreadable', detail: 'read_failed' };
        row = (data as Record<string, unknown> | null) ?? null;
      } catch {
        return { eligible: false, reason: 'unreadable', detail: 'read_failed' };
      }
      if (!row) return { eligible: false, reason: 'no_session', detail: 'not_found' };
      if (typeof row.bound_by_user_id !== 'string' || row.bound_by_user_id !== user) {
        return { eligible: false, reason: 'no_session', detail: 'bound_by_other_user' };
      }
      const status = checkRpaSessionRow(row as Parameters<typeof checkRpaSessionRow>[0], key, (deps.nowMs ?? Date.now)());
      if (status.status !== 'connected') return { eligible: false, reason: 'session_invalid', detail: status.reason };
      return { eligible: true, sessionRef: `rpa_sessions:${RPA_LINKEDIN_PLATFORM}:${member}` };
    },
  };
}

/** The default instance the Control Plane wires (EngineSelectionDeps.sessions). */
export const RPA_TENANT_SESSION_ELIGIBILITY = rpaTenantSessionEligibility();

// Compile-time proof the implementation satisfies the Control Plane's port (no runtime effect).
const _portCheck: TenantSessionEligibility = RPA_TENANT_SESSION_ELIGIBILITY;
void _portCheck;
