/**
 * WORKER-DISPATCH section 4 (E -> A), integration W2: A's ReaderSessionPort over Agent E's openSalesNavReaderSession
 * (browserSecurity/salesNavReaderSession.ts - THE only Sales Navigator reader launch site; contracts/RESULT-REPORTING.md
 * 12.4 "How A uses it"). This adapter launches nothing itself and never navigates: it
 *   1. canonicalises the run's member and maps the run's url_kind to the reader's ('lead_list' | 'search');
 *   2. restores the stored session of exactly (organization, linkedin, member) - restoreRpaSession selects by all three
 *      key columns and verifies the decrypted identity; a read failure is transient, never "no session";
 *   3. opens E's session (egress proxy, gated launcher, secure context, identity on the NEUTRAL page, then the bounded,
 *      isolated reader whose readPage applies E's validator: envelope failure -> unknown/page_unconfirmed);
 *   4. on a login wall / another account: wipes the stored session fenced on the RESTORED version (the runner's rule,
 *      rpaPlaywrightRunner.ts), so a fresh login made meanwhile is never wiped;
 *   5. maps E's refusal codes onto A's ReaderSessionFailure vocabulary (A-Q3: auth -> auth_expired, resumable after the
 *      customer signs in; engine -> release, 5 in a row -> paused_engine_unavailable/engine_offline).
 * Every refusal happens BEFORE any reservation and before any list page is requested (E: targetVisited false).
 *
 * observedMemberId: E's open succeeds only on an identity MATCH on the neutral page (server bytes; the DOM can only
 * refuse), i.e. the member observed equals the bound member - so the canonical bound member IS the observed one. The
 * reader re-checks the member on every page (validateWorkerReadJson -> MEMBER_MISMATCH stop).
 */
import { canonicalMemberId } from '../salesNav/contract';
import { EngineNotAttemptedError } from '../salesNav/loop';
import {
  openSalesNavReaderSession, type OpenSalesNavReaderSessionInput, type OpenSalesNavReaderSessionResult,
  type SalesNavReaderSessionRefusal,
} from '../browserSecurity/salesNavReaderSession';
import { loadSalesNavReaderScript } from '../rpaWorker/salesNavReaderScript';
import { RPA_LINKEDIN_PLATFORM } from '../rpaWorker/rpaProviderAccountResolver';
import type {
  markRpaSessionReauthRequired as MarkReauth, restoreRpaSession as Restore, RpaSessionKey,
} from '../rpaWorker/rpaSessionStore';
import type { ReaderSessionFailure, ReaderSessionPort } from './salesNavDispatchPorts';

/** E's refusal -> A's failure (RESULT-REPORTING 12.4). */
export const READER_REFUSAL_TO_FAILURE: Readonly<Record<SalesNavReaderSessionRefusal, ReaderSessionFailure>> = Object.freeze({
  RPA_SESSION_LOGIN_WALL: 'login_wall',
  RPA_SESSION_ACCOUNT_MISMATCH: 'identity_mismatch',
  // no single readable member on the neutral page: the session cannot be trusted -> auth (resumable after sign-in)
  RPA_SESSION_IDENTITY_UNREADABLE: 'session_invalid',
  RPA_SESSION_IDENTITY_UNVERIFIABLE: 'session_invalid',
  // the identity page was not confirmed (transport / an off-list hop): transient, only the neutral page was requested
  RPA_IDENTITY_PAGE_UNCONFIRMED: 'env_not_ready',
  RPA_IDENTITY_PAGE_NOT_ALLOWED: 'env_not_ready',
  RPA_SALESNAV_READER_MISSING: 'reader_missing',
  RPA_EGRESS_GUARD_UNAVAILABLE: 'env_not_ready',
  RPA_BROWSER_LAUNCH_FAILED: 'launch_failed',
  RPA_ISOLATION_UNAVAILABLE: 'isolation_unavailable',
});

export interface SalesNavReaderSessionPortDeps {
  readonly restore?: typeof Restore;
  readonly wipe?: typeof MarkReauth;
  readonly open?: (input: OpenSalesNavReaderSessionInput) => Promise<OpenSalesNavReaderSessionResult>;
  readonly readerScript?: () => string | null;
  /**
   * Disconnect: is the stored session the drive restored still THAT active row? Asked before EVERY page; 'gone' (revoked,
   * re-authenticated, replaced or deleted) pauses auth_expired/logged_out, not attempted; 'unreadable' is a not-attempted
   * engine stop (never "still active"). Default: a read of rpa_sessions by the three key columns.
   */
  readonly stillActive?: (key: RpaSessionKey, version: { updatedAt: string | null }) => Promise<'active' | 'gone' | 'unreadable'>;
}

/** The default per-page re-check: same row, still 'active', same version (updated_at) as restored. */
export async function storedSessionStillActive(
  key: RpaSessionKey, version: { updatedAt: string | null }, table?: (name: string) => any,
): Promise<'active' | 'gone' | 'unreadable'> {
  try {
    const t = table ?? (await import('../../db/writeOwner')).ownedDbTable;
    const { data, error } = await t('rpa_sessions').select('session_state, updated_at')
      .eq('organization_id', key.organizationId).eq('platform', key.platform).eq('provider_account_id', key.providerAccountId)
      .maybeSingle();
    if (error) return 'unreadable';
    const row = data as { session_state?: unknown; updated_at?: unknown } | null;
    if (!row || row.session_state !== 'active' || !version.updatedAt || row.updated_at !== version.updatedAt) return 'gone';
    return 'active';
  } catch {
    return 'unreadable';
  }
}

const readerUrlKind = (k: unknown): 'lead_list' | 'search' | null =>
  (k === 'lead_list' ? 'lead_list' : k === 'people_search' || k === 'saved_search' ? 'search' : null);

/** Lazy, so loading the dispatch module does not load the session store (and its key material) until a drive needs it. */
const defaultRestore: typeof Restore = async (...a) => (await import('../rpaWorker/rpaSessionStore')).restoreRpaSession(...a);
const defaultWipe: typeof MarkReauth = async (...a) => (await import('../rpaWorker/rpaSessionStore')).markRpaSessionReauthRequired(...a);

export function salesNavReaderSessionPort(deps: SalesNavReaderSessionPortDeps = {}): ReaderSessionPort {
  const readerScript = deps.readerScript ?? loadSalesNavReaderScript;
  return {
    async ready() {
      try { return !!readerScript(); } catch { return false; }
    },
    async open({ organizationId, memberId, urlKind, userId }) {
      const member = canonicalMemberId(memberId);
      if (!organizationId || !member) return { ok: false, code: 'no_session' };
      if (typeof userId !== 'string' || !userId) return { ok: false, code: 'no_session' };   // P0-5: no run user
      const kind = readerUrlKind(urlKind);
      if (!kind) return { ok: false, code: 'reader_missing' };
      // C1: only a session sealed for Sales Navigator READS (purpose salesnav_read) is restored for a drive
      const key: RpaSessionKey = { organizationId, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: member, purpose: 'salesnav_read' };

      let restored: Awaited<ReturnType<typeof Restore>>;
      try { restored = await (deps.restore ?? defaultRestore)(key); } catch { restored = { ok: false, reason: 'read_failed' }; }
      if (!restored || restored.ok !== true) {
        const reason = restored && restored.ok === false ? restored.reason : 'read_failed';
        return { ok: false, code: reason === 'read_failed' ? 'env_not_ready' : reason === 'not_found' ? 'no_session' : 'session_invalid' };
      }
      // P0-5: the login restored HERE must be the run user's own (a rebind by another user after the eligibility
      // check is caught on the row actually opened). Refused before any browser launch; nothing is wiped.
      if (restored.boundByUserId !== userId) return { ok: false, code: 'no_session' };

      let r: OpenSalesNavReaderSessionResult;
      try {
        r = await (deps.open ?? openSalesNavReaderSession)({
          actingMemberUrn: `urn:li:fsd_profile:${member}`, urlKind: kind, storageState: restored.state,
        });
      } catch {
        return { ok: false, code: 'launch_failed' };
      }
      if (!r || r.ok !== true) {
        const code = r && r.ok === false ? r.code : 'RPA_BROWSER_LAUNCH_FAILED';
        const wipeReason = code === 'RPA_SESSION_LOGIN_WALL' ? 'login_wall' : code === 'RPA_SESSION_ACCOUNT_MISMATCH' ? 'account_mismatch' : null;
        if (wipeReason) {
          try { await (deps.wipe ?? defaultWipe)(key, wipeReason, { source: 'salesnav_dispatch' }, restored.version); } catch { /* the refusal stands */ }
        }
        return { ok: false, code: READER_REFUSAL_TO_FAILURE[code] ?? 'launch_failed' };
      }
      const s = r;
      const stillActive = deps.stillActive ?? ((k: RpaSessionKey, v: { updatedAt: string | null }) => storedSessionStillActive(k, v));
      const version = restored.version;
      // Disconnect: a drive stops at its NEXT page once the stored session was revoked (or replaced) - nothing more is read
      const readPage: typeof s.readPage = async (cmd) => {
        let st: 'active' | 'gone' | 'unreadable';
        try { st = await stillActive(key, version); } catch { st = 'unreadable'; }
        if (st === 'gone') return { engineStop: 'pause', status: 'auth_expired', code: 'logged_out', pageDisposition: 'not_attempted' };
        if (st !== 'active') throw new EngineNotAttemptedError('engine_offline');
        return s.readPage(cmd);
      };
      return {
        ok: true,
        session: { readPage, observedMemberId: member, readerVersion: s.readerVersion, close: () => s.close() },
      };
    },
  };
}
