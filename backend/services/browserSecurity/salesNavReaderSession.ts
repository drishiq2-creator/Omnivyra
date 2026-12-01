import { launchBrowser, releaseBrowserResources, type PlaywrightLike } from '../browserRuntime/browserLauncher';
import type { EngineReadPage } from '../salesNav/loop';
import { ACCEPTED_READER_VERSIONS } from '../salesNav/contract';
import { createSalesNavPlaywrightReader, type SalesNavReaderStop } from '../rpaWorker/salesNavPlaywrightReader';
import { loadSalesNavReaderScript } from '../rpaWorker/salesNavReaderScript';
import { verifyIdentityOnNeutralPage } from '../rpaWorker/rpaSessionIdentity';
import { SALESNAV_IDENTITY_PAGE } from './navigationPolicy';
import { createSecureContext, secureLaunchOptions, type SecureContextHandle, type SecureLaunch } from './secureBrowserContext';
import type { EgressProxyOptions } from './egressProxy';

/**
 * Agent E -> A (register: "E provides openSalesNavReaderSession (the only launch site), validator, bounded evaluate,
 * EngineNotAttemptedError only before navigation"). THE ONE place a Sales Navigator reader browser is launched.
 *
 *   1. the reader script is on disk                                 else RPA_SALESNAV_READER_MISSING   (nothing started)
 *   2. the egress proxy listens (egressProxy.ts)                     else RPA_EGRESS_GUARD_UNAVAILABLE  (nothing launched)
 *   3. launchBrowser (the gated launcher) through that proxy         else RPA_BROWSER_LAUNCH_FAILED     (code of the launcher's refusal kept)
 *   4. ONE secure context for this drive's restored session          else RPA_ISOLATION_UNAVAILABLE     (no CDP / no context)
 *   5. identity on the NEUTRAL Sales Navigator page, never a list:
 *        login wall -> RPA_SESSION_LOGIN_WALL; another member -> RPA_SESSION_ACCOUNT_MISMATCH;
 *        no single member -> RPA_SESSION_IDENTITY_UNREADABLE; off-list hop / no response -> RPA_IDENTITY_PAGE_*
 *   6. match -> the bounded, isolated, validated readPage for driveRunUnderLease, plus close().
 * Every refusal closes what it opened and says targetVisited: false (no list / search page was ever requested), so A
 * maps it to a NOT-ATTEMPTED outcome (A-Q3: session invalid / login wall / mismatch at claim -> auth_expired /
 * logged_out, pageDisposition not_attempted) BEFORE any reservation is taken. The session wipe (mismatch, login wall)
 * is A's call - A holds the session key and restored version (rpaSessionStore.markRpaSessionReauthRequired), exactly
 * as rpaPlaywrightRunner does.
 */

export type SalesNavReaderSessionRefusal =
  | 'RPA_SALESNAV_READER_MISSING' | 'RPA_EGRESS_GUARD_UNAVAILABLE' | 'RPA_BROWSER_LAUNCH_FAILED' | 'RPA_ISOLATION_UNAVAILABLE'
  | 'RPA_SESSION_LOGIN_WALL' | 'RPA_SESSION_ACCOUNT_MISMATCH' | 'RPA_SESSION_IDENTITY_UNREADABLE'
  | 'RPA_SESSION_IDENTITY_UNVERIFIABLE' | 'RPA_IDENTITY_PAGE_NOT_ALLOWED' | 'RPA_IDENTITY_PAGE_UNCONFIRMED';

export interface OpenSalesNavReaderSessionInput {
  /** urn:li:fsd_profile:<id> of the run's bound member. */
  readonly actingMemberUrn: string;
  readonly urlKind: 'lead_list' | 'search';
  /** The restored Playwright storageState of exactly this organization + linkedin + member (A restores it). */
  readonly storageState: unknown;
  readonly playwright?: PlaywrightLike;
  readonly navTimeoutMs?: number;
  readonly evalDeadlineMs?: number;
  /** Browser close bound (default: the launcher's 5 s). */
  readonly closeTimeoutMs?: number;
  readonly onStop?: (stop: SalesNavReaderStop) => void;
  /** Tests only. */
  readonly deps?: {
    readonly launch?: typeof launchBrowser;
    readonly proxy?: Partial<EgressProxyOptions>;
    readonly readerScript?: () => string | null;
    readonly launchExtraArgs?: readonly string[];
    /** Tests only: called with the secure context before the identity navigation (e.g. to install fixtures). */
    readonly onContext?: (handle: SecureContextHandle) => Promise<void> | void;
  };
}

export type OpenSalesNavReaderSessionResult =
  | {
    readonly ok: true;
    readonly readPage: EngineReadPage;
    readonly readerVersion: string;
    /** false once the page is closed or hung: A's engineAvailable() (asked BEFORE each page is opened). */
    isAvailable(): boolean;
    /** Hosts the route guard refused and the egress proxy's verdict counts (diagnostics: host names only). */
    diagnostics(): { readonly blockedHosts: readonly string[]; readonly egress: { allowed: number; refused: number } };
    close(): Promise<void>;
  }
  | { readonly ok: false; readonly code: SalesNavReaderSessionRefusal; readonly targetVisited: false; readonly identityPageVisited: boolean };

export async function openSalesNavReaderSession(input: OpenSalesNavReaderSessionInput): Promise<OpenSalesNavReaderSessionResult> {
  const refuse = (code: SalesNavReaderSessionRefusal, identityPageVisited = false) =>
    ({ ok: false as const, code, targetVisited: false as const, identityPageVisited });
  const readerScript = input.deps?.readerScript ?? loadSalesNavReaderScript;
  if (!readerScript()) return refuse('RPA_SALESNAV_READER_MISSING');

  let secure: SecureLaunch;
  try { secure = await secureLaunchOptions('salesnav_read', input.deps?.proxy ?? {}); } catch { return refuse('RPA_EGRESS_GUARD_UNAVAILABLE'); }

  let browser: any = null;
  let handle: SecureContextHandle | null = null;
  const closeAll = async () => {
    try { await handle?.close(); } catch { /* bounded below */ }
    try { await releaseBrowserResources({ browser }, input.closeTimeoutMs); } catch { /* never throws */ }
    try { await secure.egress.close(); } catch { /* gone */ }
  };
  try {
    browser = await (input.deps?.launch ?? launchBrowser)({
      purpose: 'salesnav-reader', playwright: input.playwright, proxy: secure.proxy,
      extraArgs: [...secure.extraArgs, ...(input.deps?.launchExtraArgs ?? [])],
    });
  } catch {
    await closeAll();
    return refuse('RPA_BROWSER_LAUNCH_FAILED');
  }
  try {
    handle = await createSecureContext(browser, { purpose: 'salesnav_read', storageState: input.storageState, evalDeadlineMs: input.evalDeadlineMs });
    if (input.deps?.onContext) await input.deps.onContext(handle);
  } catch {
    await closeAll();
    return refuse('RPA_ISOLATION_UNAVAILABLE');
  }

  const identity = await verifyIdentityOnNeutralPage(handle.target, {
    platform: 'linkedin', boundProviderAccountId: input.actingMemberUrn, purpose: 'salesnav_read',
    identityPage: SALESNAV_IDENTITY_PAGE, navTimeoutMs: input.navTimeoutMs, readerScript,
  }).catch(() => ({ verdict: 'navigation_failed' as const, code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' as const }));
  if (identity.verdict !== 'match') {
    await closeAll();
    return refuse((identity as { code: SalesNavReaderSessionRefusal }).code, true);
  }

  const reader = createSalesNavPlaywrightReader({
    target: handle.target, actingMemberUrn: input.actingMemberUrn, urlKind: input.urlKind,
    navTimeoutMs: input.navTimeoutMs, onStop: input.onStop, readerScript,
  });
  if (reader.ok === false) {
    await closeAll();
    return refuse(reader.code, true);
  }
  const h = handle;
  let closed = false;
  return {
    ok: true,
    readPage: reader.readPage,
    readerVersion: ACCEPTED_READER_VERSIONS[0],
    isAvailable: () => !closed && !h.target.isClosed(),
    diagnostics: () => {
      const s = secure.egress.stats();
      return { blockedHosts: h.blockedHosts(), egress: { allowed: s.allowed, refused: s.refused } };
    },
    async close() { if (closed) return; closed = true; await closeAll(); },
  };
}
