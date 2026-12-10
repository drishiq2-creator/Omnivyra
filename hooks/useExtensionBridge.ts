import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizePlatform } from '@/utils/platformIcons';
import { runSharedPoll } from '@/utils/pollingGuards';
import { BROWSER_SYNC_SUSPENDED, BROWSER_SYNC_SUSPENDED_NOTICE } from '@/lib/engagement/browserSyncSuspension';
import { pairingRefusalError, type ClaimCodeResult } from './extensionPairingRefusal';

type ExtensionAuthState = {
  isAuthenticated?: boolean;
  /** RC7: the worker has not finished restoring its stored session yet - the answer is not a sign-in state. */
  pending?: boolean;
  orgId?: string | null;
  userId?: string | null;
  user?: { name?: string | null; email?: string | null } | null;
  error?: string;
};

type ExtensionPlatformState = {
  openTabCount: number;
  hasOpenTab: boolean;
  hasMessagingTab?: boolean;
  hasFeedTab?: boolean;
  hasSalesNavigatorTab?: boolean;
  hasRecruiterTab?: boolean;
  enabled: boolean;
};

export type ExtensionPlatformRow = {
  platform: string;
  configured: boolean;
  browserEnabled: boolean;
  hasOpenTab: boolean;
  openTabCount: number;
  hasMessagingTab: boolean;
  hasFeedTab: boolean;
  hasSalesNavigatorTab: boolean;
  hasRecruiterTab: boolean;
};

type ExtensionStatus = {
  success?: boolean;
  runtimeId?: string | null;
  version?: string | null;
  supportedPlatforms?: string[];
  auth?: ExtensionAuthState | null;
  platforms?: Record<string, ExtensionPlatformState>;
  message?: string;
  /** Why the extension was signed out ({ code, at }), or null (WS3 item 7). */
  signedOut?: { code?: string | null; at?: number | null } | null;
};

type ExtensionTokenPayload = {
  userId: string;
  orgId: string;
  sessionToken: string;
  apiBaseUrl?: string;
  expiresAt?: number;
  user?: {
    id?: string;
    name?: string | null;
    email?: string | null;
  };
};

// 1.5s was too tight: a freshly-spun SW (cold start, post-reload) often
// can't reply that fast, the bridge timer fires, extensionError gets set,
// and the auto-bootstrap useEffect on /engagement bails before retrying.
// 5s gives the SW comfortable headroom while still failing fast when no
// extension is installed at all.
const RESPONSE_TIMEOUT_MS = 5000;
const AUTH_RESPONSE_TIMEOUT_MS = 15000;
/**
 * 2026-12-07 (1C): how long a PRODUCT pairing (the Sales Navigator page) waits for the claim-code result. The worker's
 * worst case is longer than the legacy 15 s: its POST /api/extension/redeem fetch has no client timeout (bounded only
 * by the server function, ~10-15 s on a cold start), then acceptServerIssuedSession validates the new session (up to
 * 15 s), plus the run-tab sweep and storage writes. 15 + 15 + margin => 45 s. A wait that still runs out is NOT an
 * error: it resolves as PAIR_UNCONFIRMED and the page reads the extension to learn what happened.
 */
export const PRODUCT_PAIR_RESPONSE_TIMEOUT_MS = 45000;
/** The claim-code result that never arrived within the wait: the pairing may still complete in the extension. */
export const PAIR_UNCONFIRMED = 'PAIR_UNCONFIRMED';
const PLATFORM_SYNC_TIMEOUT_MS = 15000;
const PLATFORM_ACTION_TIMEOUT_MS = 45000;

/** Extension products that answer only page messages addressed to them (extension commandCenterBridge.js). */
export type ExtensionProduct = 'salesnav' | 'linkedin_engagement';

/**
 * WS3 B1: the claim-code message. With a product it is addressed to exactly that
 * extension (two Omnivyra LinkedIn extensions may share the page; each redeems
 * only codes addressed to it). Without one it is the unchanged legacy message.
 */
export function buildClaimCodeMessage(claimCode: string, product?: ExtensionProduct) {
  return product
    ? { type: 'OMNIVYRA_CLAIM_CODE', product, data: { claim_code: claimCode } }
    : { type: 'OMNIVYRA_CLAIM_CODE', data: { claim_code: claimCode } };
}

/**
 * Review 2 S4-10: WHICH packages legitimately answer a page message addressed to a product - exactly the extension's
 * own rule (shared/product.js answersPageProduct + commandCenterBridge.js REPLY_PRODUCT = the package's PRODUCT):
 *   salesnav             only the Sales Navigator package (PRODUCT 'salesnav'); the combined source build answers
 *                        ENGAGEMENT-addressed messages only, so a 'combined' reply to a salesnav-addressed message
 *                        cannot be legitimate;
 *   linkedin_engagement  the engagement package AND the combined source build (it replies product: 'combined').
 */
export const ANSWERING_PRODUCTS: Readonly<Record<ExtensionProduct, readonly string[]>> = Object.freeze({
  salesnav: Object.freeze(['salesnav']),
  linkedin_engagement: Object.freeze(['linkedin_engagement', 'combined']),
});

/** A reply counts only if it has the expected type and, when a product was addressed, comes from a package that answers it. */
export function isReplyFor(data: unknown, responseType: string, product?: ExtensionProduct): boolean {
  const d = data as { type?: unknown; product?: unknown } | null;
  if (!d || d.type !== responseType) return false;
  if (!product) return true;
  const answering = ANSWERING_PRODUCTS[product];
  return !!answering && typeof d.product === 'string' && answering.includes(d.product);
}

function waitForWindowMessage<T>(responseType: string, timeoutMs = RESPONSE_TIMEOUT_MS, product?: ExtensionProduct): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      window.removeEventListener('message', handleMessage);
      reject(new Error(`Timed out waiting for ${responseType}`));
    }, timeoutMs);

    function handleMessage(event: MessageEvent) {
      if (event.source !== window) return;
      if (!isReplyFor(event.data, responseType, product)) return;

      window.clearTimeout(timeout);
      window.removeEventListener('message', handleMessage);
      resolve((event.data?.data ?? event.data) as T);
    }

    window.addEventListener('message', handleMessage);
  });
}

async function requestExtensionStatus(): Promise<ExtensionStatus> {
  const responsePromise = waitForWindowMessage<ExtensionStatus>('OMNIVYRA_EXTENSION_STATUS_RESPONSE');
  window.postMessage({ type: 'OMNIVYRA_EXTENSION_STATUS_REQUEST' }, '*');
  return await responsePromise;
}

async function requestAuthState(): Promise<ExtensionAuthState> {
  const responsePromise = waitForWindowMessage<ExtensionAuthState>('OMNIVYRA_EXTENSION_AUTH_STATE');
  window.postMessage({ type: 'OMNIVYRA_REQUEST_AUTH_STATE' }, '*');
  return await responsePromise;
}

async function updatePlatformState(platform: string, enabled: boolean) {
  const responsePromise = waitForWindowMessage<{ success?: boolean; message?: string }>(
    'OMNIVYRA_PLATFORM_STATE_RESULT'
  );
  window.postMessage({
    type: 'OMNIVYRA_SET_PLATFORM_STATE',
    data: { platform, enabled }
  }, '*');
  return await responsePromise;
}

async function authenticateExtensionToken(_payload: ExtensionTokenPayload) {
  // LEGACY PATH DISABLED. The web app must no longer forward session
  // tokens to the extension via postMessage. Use redeemWithClaimCode()
  // below, which sends only a one-time claim code; the extension service
  // worker fetches the real token + HMAC secret directly from the backend.
  return {
    success: false,
    message: 'Direct token forwarding is disabled. Use redeemWithClaimCode() instead.',
  };
}

async function redeemWithClaimCode(claimCode: string, product?: ExtensionProduct, timeoutMs: number = AUTH_RESPONSE_TIMEOUT_MS) {
  const responsePromise = waitForWindowMessage<ClaimCodeResult>(
    'OMNIVYRA_CLAIM_CODE_RESULT',
    timeoutMs,
    product,
  );
  window.postMessage(buildClaimCodeMessage(claimCode, product), window.location.origin);
  return await responsePromise;
}

/** What ONE product's extension reports about itself (its own GET_EXTENSION_STATUS; never a token or secret). */
export type ProductExtensionStatus =
  | { detected: false }
  /** I-2: the extension answered but could not report its state (e.g. its background worker failed): never "not signed in". */
  /**
   * 2026-12-07 (1A): pending = the worker is still restoring its stored session (RC7 auth.pending). Not a sign-in state:
   * never "not signed in", never a session; it is re-read (isSettledProductStatus) and shown as "Checking".
   */
  | { detected: true; readable: false; pending?: true }
  | {
    detected: true;
    readable: true;
    version: string | null;
    runtimeId: string | null;
    auth: { isAuthenticated: boolean; orgId: string | null; userId: string | null };
    /** Why the extension was signed out ({ code, at }), or null. */
    signedOut: { code?: string | null; at?: number | null } | null;
  };

/**
 * 2026-12-01: ask exactly ONE product's extension for its status (installation, version, Omnivyra sign-in, why it was
 * signed out). The request is addressed to `product`, so only that package answers (commandCenterBridge.js product
 * filter) and only its reply counts (isReplyFor). No answer within the timeout = not detected in this Chrome profile.
 * Read-only: nothing is redeemed, started or read from any provider page.
 */
export async function requestProductExtensionStatus(product: ExtensionProduct, timeoutMs = RESPONSE_TIMEOUT_MS): Promise<ProductExtensionStatus> {
  const responsePromise = waitForWindowMessage<ExtensionStatus & { signedOut?: { code?: string | null; at?: number | null } | null }>(
    'OMNIVYRA_EXTENSION_STATUS_RESPONSE', timeoutMs, product,
  );
  window.postMessage({ type: 'OMNIVYRA_EXTENSION_STATUS_REQUEST', product }, window.location.origin);
  let s: ExtensionStatus & { signedOut?: { code?: string | null; at?: number | null } | null };
  try { s = await responsePromise; } catch { return { detected: false }; }
  // I-2: the bridge answers { success: false, message } when the worker could not answer - that is not a state
  if (!s || (s as { success?: unknown }).success !== true) return { detected: true, readable: false };
  const signedOut = s?.signedOut && typeof s.signedOut === 'object' ? s.signedOut : null;
  // 1A (the engagement path's classifyBridgeRead rule): a pending answer is not a sign-in state - unless the extension
  // recorded WHY it stopped (a definite sign-out reason is believed). Fail-closed: a pending answer is never a session,
  // whatever isAuthenticated it carries.
  // RC8.4 also puts `pending` at the reply's top level (GET_EXTENSION_STATUS); either one means "not a state yet"
  if (s?.auth?.pending === true || (s as { pending?: unknown }).pending === true) {
    if (!signedOut?.code) return { detected: true, readable: false, pending: true };
    return {
      detected: true,
      readable: true,
      version: typeof s?.version === 'string' ? s.version : null,
      runtimeId: typeof s?.runtimeId === 'string' ? s.runtimeId : null,
      auth: { isAuthenticated: false, orgId: null, userId: null },
      signedOut,
    };
  }
  return {
    detected: true,
    readable: true,
    version: typeof s?.version === 'string' ? s.version : null,
    runtimeId: typeof s?.runtimeId === 'string' ? s.runtimeId : null,
    auth: {
      isAuthenticated: s?.auth?.isAuthenticated === true,
      orgId: typeof s?.auth?.orgId === 'string' ? s.auth.orgId : null,
      userId: typeof s?.auth?.userId === 'string' ? s.auth.userId : null,
    },
    signedOut,
  };
}

/**
 * Pair (sign in) an Omnivyra extension for the company: a one-time claim code, addressed to `product` when given (S4-10:
 * the Sales Navigator page pairs product 'salesnav'). Pairing only redeems a session - it never starts extraction.
 * Standalone (no polling), so a page can pair without mounting the whole bridge.
 */
export async function pairExtensionWithClaimCode(organizationId: string, product?: ExtensionProduct) {
  const claimCode = await fetchClaimCode(organizationId);
  return redeemWithClaimCode(claimCode, product);
}

/**
 * 2026-12-07 (1C): pair ONE product's extension (the Sales Navigator page). Unlike pairExtensionWithClaimCode (the
 * engagement path, unchanged: 15 s, throws on timeout) it waits PRODUCT_PAIR_RESPONSE_TIMEOUT_MS and a wait that runs
 * out RESOLVES { success:false, code: PAIR_UNCONFIRMED } - the worker may still finish the redeem, so the caller reads
 * the extension's status to learn the outcome (nothing here treats an unconfirmed pairing as signed in). A claim-code
 * (bootstrap) failure still throws: nothing was sent to the extension.
 */
export async function pairProductExtension(
  organizationId: string,
  product?: ExtensionProduct,
  timeoutMs: number = PRODUCT_PAIR_RESPONSE_TIMEOUT_MS,
): Promise<ClaimCodeResult> {
  const claimCode = await fetchClaimCode(organizationId);
  try {
    return await redeemWithClaimCode(claimCode, product, timeoutMs);
  } catch {
    return { success: false, code: PAIR_UNCONFIRMED, message: 'The extension did not confirm the sign-in in time.' };
  }
}

async function fetchClaimCode(organizationId: string) {
  const res = await fetch('/api/extension/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ organization_id: organizationId }),
  });
  const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: { claim_code?: string }; error?: string };
  if (!res.ok || !json?.success || !json?.data?.claim_code) {
    throw new Error(json?.error || `Bootstrap failed (${res.status})`);
  }
  return json.data.claim_code;
}

async function triggerPlatformSyncRequest(platform: string) {
  const responsePromise = waitForWindowMessage<{ success?: boolean; message?: string }>(
    'OMNIVYRA_PLATFORM_SYNC_RESULT',
    PLATFORM_SYNC_TIMEOUT_MS
  );
  window.postMessage({
    type: 'OMNIVYRA_TRIGGER_PLATFORM_SYNC',
    data: { platform }
  }, '*');
  return await responsePromise;
}

async function pollExtensionCommandsNowRequest() {
  const responsePromise = waitForWindowMessage<{ success?: boolean; message?: string }>(
    'OMNIVYRA_POLL_COMMANDS_RESULT',
    PLATFORM_ACTION_TIMEOUT_MS
  );
  window.postMessage({ type: 'OMNIVYRA_POLL_COMMANDS_NOW' }, window.location.origin);
  return await responsePromise;
}

/**
 * UAT-01 / UAT-08 / UAT-09 (owner 2026-12-03): what ONE read of the extension (status + auth) means.
 *
 *   'ok'          both answered with a real state;
 *   'unreachable' no status answer (timeout: the bridge was not listening yet - a request posted before the content
 *                 script loaded is lost - or the worker was waking up), or the bridge answered success:false;
 *   'auth_unknown' the status answered but the auth answer did not carry a state: a timeout, the bridge's
 *                 { isAuthenticated:false, error } (it could not reach the worker), or RC7's { pending:true } (the
 *                 worker is still restoring its stored session);
 *   'unconfirmed_signout' the extension was signed in (same runtime) and now says signed out with NO sign-out reason.
 *                 A woken MV3 worker answers isAuthenticated:false until its stored session is restored (1.5.8
 *                 background/serviceWorker.js GET_AUTH_STATE reads memory without awaiting init()), so this is
 *                 re-read before it is believed. A real sign-out carries a reason (SIGNED_OUT, SESSION_REVOKED, ...).
 * Only 'ok' is applied as-is; the others are re-read on a bounded schedule (readExtensionWithRetry).
 */
export type BridgeReadKind = 'ok' | 'unreachable' | 'auth_unknown' | 'unconfirmed_signout';
export interface BridgeRead { kind: BridgeReadKind; status: ExtensionStatus | null; auth: ExtensionAuthState | null }

export function classifyBridgeRead(
  statusResult: PromiseSettledResult<ExtensionStatus>,
  authResult: PromiseSettledResult<ExtensionAuthState>,
  previous: { status: ExtensionStatus | null; auth: ExtensionAuthState | null } | null,
): BridgeRead {
  const status = statusResult.status === 'fulfilled' ? statusResult.value : null;
  if (!status || (status as { success?: unknown }).success !== true) return { kind: 'unreachable', status: null, auth: null };
  const auth = authResult.status === 'fulfilled' ? authResult.value : null;
  const reason = status.signedOut && typeof status.signedOut === 'object' ? status.signedOut.code : null;
  if (!auth || typeof auth !== 'object' || typeof auth.error === 'string' || auth.pending === true) {
    // W-3: a definite sign-out reason (SESSION_REVOKED, SIGNED_OUT, ...) is believed even when the auth reply could
    // not be produced - the extension recorded WHY it stopped, so "keep the last known session" would be wrong.
    if (reason) return { kind: 'ok', status, auth: { isAuthenticated: false, orgId: null, userId: null } };
    return { kind: 'auth_unknown', status, auth: null };
  }
  const wasSignedIn = previous?.auth?.isAuthenticated === true
    && !!previous.status?.runtimeId && previous.status.runtimeId === status.runtimeId;
  if (wasSignedIn && auth.isAuthenticated !== true && !reason) return { kind: 'unconfirmed_signout', status, auth };
  return { kind: 'ok', status, auth };
}

/** Bounded re-read schedule (ms after each failed read): about 10.5 s in all, then the last answer stands. */
export const BRIDGE_RETRY_DELAYS_MS: readonly number[] = Object.freeze([1500, 3000, 6000]);
/** After a successful pairing: re-read until the extension reports the session (it stores it asynchronously). */
export const PAIR_CONFIRM_DELAYS_MS: readonly number[] = Object.freeze([300, 700, 1500, 3000]);

const realSleep = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/**
 * Read the extension, re-reading on the bounded schedule while the answer is not a settled state (`accept` says what
 * counts as settled; by default only 'ok'). Returns the last read either way - the caller decides what an unsettled
 * final read means. Never loops unboundedly.
 */
export async function readExtensionWithRetry(
  read: () => Promise<[PromiseSettledResult<ExtensionStatus>, PromiseSettledResult<ExtensionAuthState>]>,
  previous: { status: ExtensionStatus | null; auth: ExtensionAuthState | null } | null,
  delays: readonly number[] = BRIDGE_RETRY_DELAYS_MS,
  accept: (r: BridgeRead) => boolean = (r) => r.kind === 'ok',
  sleep: (ms: number) => Promise<void> = realSleep,
  onAttempt?: (r: BridgeRead) => void,
): Promise<BridgeRead> {
  let last: BridgeRead = { kind: 'unreachable', status: null, auth: null };
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    const [st, au] = await read();
    last = classifyBridgeRead(st, au, previous);
    if (accept(last)) return last;
    if (attempt < delays.length) onAttempt?.(last);
  }
  return last;
}

async function readExtensionOnce(): Promise<[PromiseSettledResult<ExtensionStatus>, PromiseSettledResult<ExtensionAuthState>]> {
  const [st, au] = await Promise.allSettled([requestExtensionStatus(), requestAuthState()]);
  return [st, au];
}

/** Tests only: the bounded re-read schedule and the one-read function (both default to the real ones). */
export interface ExtensionBridgeTestOptions {
  retryDelaysMs?: readonly number[];
  readOnce?: () => Promise<[PromiseSettledResult<ExtensionStatus>, PromiseSettledResult<ExtensionAuthState>]>;
}

export function useExtensionBridge(configuredPlatforms: string[], testOptions?: ExtensionBridgeTestOptions) {
  const retryDelaysMs = testOptions?.retryDelaysMs ?? BRIDGE_RETRY_DELAYS_MS;
  const readOnce = testOptions?.readOnce ?? readExtensionOnce;
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [auth, setAuth] = useState<ExtensionAuthState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingPlatform, setUpdatingPlatform] = useState<string | null>(null);
  const [authenticating, setAuthenticating] = useState(false);
  const commandPollInFlightRef = useRef<Promise<unknown> | null>(null);

  // UAT-08/09: the last settled state, and a sequence so an older read never overwrites a newer one (a pairing's
  // confirmation read must not be undone by a background read that started before the pairing finished).
  const lastGoodRef = useRef<{ status: ExtensionStatus | null; auth: ExtensionAuthState | null } | null>(null);
  const readSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  const applyRead = useCallback((seq: number, r: BridgeRead) => {
    if (seq < appliedSeqRef.current) return;          // a newer read already landed
    appliedSeqRef.current = seq;
    if (r.kind === 'ok' || r.kind === 'unconfirmed_signout') {
      // unconfirmed_signout here = still signed out after every re-read: believe it
      setStatus(r.status);
      setAuth(r.auth);
      setError(null);
      lastGoodRef.current = { status: r.status, auth: r.auth };
    } else if (r.kind === 'auth_unknown') {
      // The extension answered but could not say whether it is signed in: keep the last known sign-in state (never
      // "signed out", which would start a re-pairing of a valid session).
      setStatus(r.status);
      setError(null);
      lastGoodRef.current = { status: r.status, auth: lastGoodRef.current?.auth ?? null };
    } else {
      setStatus(null);
      setAuth(null);
      setError('Unable to reach the Omnivyra extension');
      lastGoodRef.current = null;
    }
    setLoading(false);
  }, []);

  /** One settled read (with the bounded re-read schedule), applied unless a newer read already landed. */
  const readAndApply = useCallback(async (
    delays: readonly number[] = retryDelaysMs,
    accept?: (r: BridgeRead) => boolean,
  ) => {
    const seq = ++readSeqRef.current;
    // UAT-01: nothing shown yet (first detection) - show each answer at once ("not detected") while the bounded
    // re-reads continue, so a missing extension is not a 30-second spinner and a late bridge is still found.
    const firstDetection = lastGoodRef.current === null;
    const r = await readExtensionWithRetry(readOnce, lastGoodRef.current, delays, accept, realSleep,
      firstDetection ? (partial) => { if (lastGoodRef.current === null) applyRead(seq, partial); } : undefined);
    applyRead(seq, r);
    return r;
  }, [applyRead, retryDelaysMs, readOnce]);

  /**
   * Background refresh (mount, focus, visibility, 60 s): throttled and shared (runSharedPoll). It never flips the
   * panel back to "loading" once a state is shown, and a transient failure is re-read before it changes anything.
   */
  const refresh = useCallback(async () => {
    await runSharedPoll('extension:status', async () => { await readAndApply(); }, { startupDelayMs: 2000, minIntervalMs: 5000 });
  }, [readAndApply]);

  /** After a successful redeem: an unthrottled read, re-read until the extension reports the session (bounded). */
  const confirmPaired = useCallback(async () => {
    await readAndApply(PAIR_CONFIRM_DELAYS_MS, (r) => r.kind === 'ok' && r.auth?.isAuthenticated === true);
  }, [readAndApply]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // Extension status polling. Was 5s — way too aggressive: every refresh
    // triggers an SW round-trip + re-renders cascade through the dashboard
    // (PlatformHealthStrip, tab counts, etc.), so clicking Reply on a comment
    // would visibly flicker through a "checking platform status" loop. 60s
    // matches the platform-health hook's staleness window and is plenty
    // for an inbox surface; focus + visibility events still kick a fresh
    // refresh when the user actually returns to the tab.
    const intervalId = window.setInterval(() => {
      void refresh();
    }, 60000);

    const handleFocus = () => {
      void refresh();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refresh]);

  const setBrowserPlatformEnabled = useCallback(
    async (platform: string, enabled: boolean) => {
      setUpdatingPlatform(platform);
      try {
        const result = await updatePlatformState(platform, enabled);
        if (!result?.success) {
          throw new Error(result?.message || 'Unable to update platform state');
        }
        await refresh();
      } finally {
        setUpdatingPlatform(null);
      }
    },
    [refresh]
  );

  const authenticateExtensionSession = useCallback(
    async (payload: ExtensionTokenPayload) => {
      // BACKWARD-COMPAT SHIM. Callers that used to forward a raw session
      // token are redirected to the claim-code flow. We fetch a fresh
      // claim code for this org and send only the code to the extension.
      setAuthenticating(true);
      try {
        const orgId = payload?.orgId;
        if (!orgId) throw new Error('authenticateExtensionSession requires orgId');
        const claimCode = await fetchClaimCode(String(orgId));
        const result = await redeemWithClaimCode(claimCode);
        if (!result?.success) throw pairingRefusalError(result, 'Unable to authenticate browser extension');
        await confirmPaired();
      } finally {
        setAuthenticating(false);
      }
    },
    [confirmPaired],
  );

  const authenticateExtensionViaClaimCode = useCallback(
    async (organizationId: string, product?: ExtensionProduct) => {
      setAuthenticating(true);
      try {
        const result = await pairExtensionWithClaimCode(organizationId, product);
        // D5 item 3: a refusal after a revocation is said in the page's words; no code keeps the extension's message
        if (!result?.success) throw pairingRefusalError(result, 'Unable to authenticate browser extension');
        // UAT-08: read the NEW state now. refresh() is throttled (5 s) and joins a read already in flight, so after a
        // pairing it returned without reading (or with the pre-pairing answer) and the page kept "Connect extension".
        await confirmPaired();
        return result;
      } finally {
        setAuthenticating(false);
      }
    },
    [confirmPaired],
  );

  const triggerPlatformSync = useCallback(
    async (platform: string) => {
      // R-3: never ask the extension to collect while browser sync is suspended.
      if (BROWSER_SYNC_SUSPENDED) throw new Error(BROWSER_SYNC_SUSPENDED_NOTICE);
      const result = await triggerPlatformSyncRequest(platform);
      if (!result?.success) {
        throw new Error(result?.message || `Unable to trigger ${platform} sync`);
      }
      await refresh();
      return result;
    },
    [refresh]
  );

  const executePlatformAction = useCallback(
    async (_platform: string, _action: string, _payload: Record<string, unknown>) => {
      throw new Error('Direct platform action execution is disabled. Actions must be issued by the server.');
    },
    [],
  );

  const pollExtensionCommandsNow = useCallback(async () => {
    if (commandPollInFlightRef.current) return commandPollInFlightRef.current;
    commandPollInFlightRef.current = runSharedPoll('extension:command-poll', async () => {
      const result = await pollExtensionCommandsNowRequest();
      if (!result?.success) {
        throw new Error(result?.message || 'Unable to trigger extension command dispatch');
      }
      await refresh();
      return result;
    }).finally(() => {
      commandPollInFlightRef.current = null;
    });
    return commandPollInFlightRef.current;
  }, [refresh]);

  const mergedPlatforms = useMemo(() => {
    const configured = configuredPlatforms.map((platform) => normalizePlatform(platform));
    const extensionPlatforms = Object.keys(status?.platforms || {}).map((platform) => normalizePlatform(platform));
    const all = Array.from(new Set([...configured, ...extensionPlatforms])).filter(Boolean);

    return all.map((platform) => {
      const platformState = status?.platforms?.[platform] || status?.platforms?.[platform === 'twitter' ? 'x' : platform] || {
        openTabCount: 0,
        hasOpenTab: false,
        enabled: true
      };

      return {
        platform,
        configured: configured.includes(platform),
        browserEnabled: platformState.enabled !== false,
        hasOpenTab: Boolean(platformState.hasOpenTab),
        openTabCount: platformState.openTabCount ?? 0,
        hasMessagingTab: Boolean(platformState.hasMessagingTab),
        hasFeedTab: Boolean(platformState.hasFeedTab),
        hasSalesNavigatorTab: Boolean(platformState.hasSalesNavigatorTab),
        hasRecruiterTab: Boolean(platformState.hasRecruiterTab),
      };
    });
  }, [configuredPlatforms, status?.platforms]);

  return {
    status,
    auth,
    loading,
    error,
    refresh,
    mergedPlatforms,
    updatingPlatform,
    authenticating,
    setBrowserPlatformEnabled,
    authenticateExtensionSession,
    authenticateExtensionViaClaimCode,
    pollExtensionCommandsNow,
    triggerPlatformSync,
    executePlatformAction,
  };
}

/**
 * UAT-01 / UAT-09 for ONE product's status (the Sales Navigator readiness page): is this answer settled?
 *   - not detected, or detected but unreadable: no (the bridge may not be listening yet / the worker is waking);
 *   - pending (the worker is restoring its stored session - 2026-12-07 1A): no;
 *   - signed out with no reason right after it was signed in here (same runtime): no (a woken worker answers
 *     "signed out" until its stored session is restored);
 *   - anything else: yes.
 */
export function isSettledProductStatus(s: ProductExtensionStatus, previous: ProductExtensionStatus | null): boolean {
  if (!s.detected || !s.readable) return false;   // includes pending (readable: false)
  if (s.auth.isAuthenticated) return true;
  if (s.signedOut?.code) return true;
  const was = previous && previous.detected && previous.readable ? previous : null;
  return !(was && was.auth.isAuthenticated && was.runtimeId === s.runtimeId);
}

/**
 * G review of ffed85885 (BLOCKING 1): a readable "signed out" whose recorded reason is dated AFTER `sinceMs`. The
 * extension keeps its last sign-out reason ({ code, at: Date.now() }, same machine clock) until a session is VERIFIED,
 * so during a pairing an older reason is stale. A missing or unparseable `at` is NOT after anything.
 *
 * Known cost (G review of 3204fcaed, d): a GENUINE revocation whose reply carries no `at` is not recognised during a
 * watched sign-in, so the page shows "Checking" for up to PAIR_WATCH_MS (180 s, useSalesNavExtensionAuth) before
 * today's rule shows it as signed out. That fails closed (a pending / checking answer is never a session), and RC8.4
 * writes `at` on every sign-out (core/authBridge.js:916), so only an extension that omits it is affected.
 */
export function isSignOutSince(s: ProductExtensionStatus | null, sinceMs: number): boolean {
  if (!s || !s.detected || !s.readable || s.auth.isAuthenticated || !s.signedOut?.code) return false;
  const at = s.signedOut.at;
  return typeof at === 'number' && Number.isFinite(at) && at > sinceMs;
}

/**
 * Probe one product with the bounded re-read schedule. `onUpdate` receives every answer that may be shown (the first
 * one always; later ones only when nothing settled was shown before), so the page never waits ~30 s on a spinner.
 * Returns the final answer.
 *
 * `settled` (2026-12-07 1B/1C) replaces the default rule: after a pairing the caller passes "this company's session is
 * reported" with PAIR_CONFIRM_DELAYS_MS, so a "not signed in, no reason" read inside that window is not final.
 */
export async function probeProductWithRetry(
  probe: (product: ExtensionProduct) => Promise<ProductExtensionStatus>,
  product: ExtensionProduct,
  previous: ProductExtensionStatus | null,
  onUpdate: (s: ProductExtensionStatus) => void,
  delays: readonly number[] = BRIDGE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = realSleep,
  settled: (s: ProductExtensionStatus, previous: ProductExtensionStatus | null) => boolean = isSettledProductStatus,
): Promise<ProductExtensionStatus> {
  let last: ProductExtensionStatus = { detected: false };
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    try { last = await probe(product); } catch { last = { detected: false }; }
    if (settled(last, previous)) { onUpdate(last); return last; }
    // nothing was found before: show this answer now and keep looking. A state found before (e.g. signed in) is
    // not replaced by an unsettled answer until it is confirmed or the re-reads end.
    if (!previous || !previous.detected) onUpdate(last);
  }
  onUpdate(last);
  return last;
}
