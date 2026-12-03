import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizePlatform } from '@/utils/platformIcons';
import { runSharedPoll } from '@/utils/pollingGuards';
import { BROWSER_SYNC_SUSPENDED, BROWSER_SYNC_SUSPENDED_NOTICE } from '@/lib/engagement/browserSyncSuspension';
import { pairingRefusalText, type ClaimCodeResult } from './extensionPairingRefusal';

type ExtensionAuthState = {
  isAuthenticated?: boolean;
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

async function redeemWithClaimCode(claimCode: string, product?: ExtensionProduct) {
  const responsePromise = waitForWindowMessage<ClaimCodeResult>(
    'OMNIVYRA_CLAIM_CODE_RESULT',
    AUTH_RESPONSE_TIMEOUT_MS,
    product,
  );
  window.postMessage(buildClaimCodeMessage(claimCode, product), window.location.origin);
  return await responsePromise;
}

/** What ONE product's extension reports about itself (its own GET_EXTENSION_STATUS; never a token or secret). */
export type ProductExtensionStatus =
  | { detected: false }
  /** I-2: the extension answered but could not report its state (e.g. its background worker failed): never "not signed in". */
  | { detected: true; readable: false }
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
    signedOut: s?.signedOut && typeof s.signedOut === 'object' ? s.signedOut : null,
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

export function useExtensionBridge(configuredPlatforms: string[]) {
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [auth, setAuth] = useState<ExtensionAuthState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingPlatform, setUpdatingPlatform] = useState<string | null>(null);
  const [authenticating, setAuthenticating] = useState(false);
  const commandPollInFlightRef = useRef<Promise<unknown> | null>(null);

  const refresh = useCallback(async () => {
    await runSharedPoll('extension:status', async () => {
      setLoading(true);
      setError(null);

      try {
        const [nextStatus, nextAuth] = await Promise.all([
          requestExtensionStatus(),
          requestAuthState()
        ]);

        setStatus(nextStatus);
        setAuth(nextAuth);
      } catch (err) {
        setStatus(null);
        setAuth(null);
        setError(err instanceof Error ? err.message : 'Unable to reach the Omnivyra extension');
      } finally {
        setLoading(false);
      }
    }, { startupDelayMs: 2000, minIntervalMs: 5000 });
  }, []);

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
        if (!result?.success) {
          throw new Error(pairingRefusalText(result) ?? (result?.message || 'Unable to authenticate browser extension'));
        }
        await refresh();
      } finally {
        setAuthenticating(false);
      }
    },
    [refresh],
  );

  const authenticateExtensionViaClaimCode = useCallback(
    async (organizationId: string, product?: ExtensionProduct) => {
      setAuthenticating(true);
      try {
        const result = await pairExtensionWithClaimCode(organizationId, product);
        // D5 item 3: a refusal after a revocation is said in the page's words; no code keeps the extension's message
        if (!result?.success) throw new Error(pairingRefusalText(result) ?? (result?.message || 'Unable to authenticate browser extension'));
        await refresh();
        return result;
      } finally {
        setAuthenticating(false);
      }
    },
    [refresh],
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
