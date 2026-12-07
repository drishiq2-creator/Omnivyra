/**
 * UAT-16 (owner 2026-12-06): ONE authoritative Sales Navigator extension-auth state per page.
 *
 * Before this, the onboarding checklist and the readiness panel each probed the extension on their own, so a
 * successful sign-in in the panel left the checklist on "Action needed" until a hard refresh. A page that shows both
 * creates this state ONCE and hands it to both (SalesNavOnboardingChecklist / SalesNavReadinessPanel `extensionAuth`);
 * each component keeps its own private instance when none is given, so every existing page behaves as before.
 *
 *   - status: what the SALES NAVIGATOR package says about itself (requestProductExtensionStatus('salesnav')), read on
 *     the bridge's bounded re-read schedule (probeProductWithRetry - UAT-01/UAT-09). null = the first read has not
 *     answered yet ("Checking").
 *   - refresh({ background: true }): re-reads WITHOUT clearing the shown state (after a sign-in or a server-confirmed
 *     revoke), so nothing flips back to "Checking"/"Connecting" while it re-validates. Only the newest read may update.
 *
 * Read-only: nothing is redeemed, started or read from LinkedIn. The company/user comparison stays with the consumers
 * (signedInHereOf / sameOmnivyraUser), which receive the same status object.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { probeProductWithRetry, requestProductExtensionStatus, type ProductExtensionStatus } from '@/hooks/useExtensionBridge';

export interface SalesNavExtensionAuthRefreshOptions {
  background?: boolean;
  /**
   * 2026-12-07 (1B/1C): what counts as a settled answer for THIS read (default: isSettledProductStatus) and its re-read
   * schedule (default: the hook's). After a pairing the panel passes "this company's session is reported" with
   * PAIR_CONFIRM_DELAYS_MS, so a mid-pairing "not signed in, no reason" is re-read instead of believed.
   */
  settled?: (s: ProductExtensionStatus, previous: ProductExtensionStatus | null) => boolean;
  delays?: readonly number[];
}

/** What one refresh learned: its final answer, and whether ANY read in it got an answer from the extension. */
export interface SalesNavExtensionAuthRefreshOutcome {
  readonly status: ProductExtensionStatus;
  readonly answered: boolean;
}

export interface SalesNavExtensionAuth {
  /** null = the first read has not answered yet. */
  readonly status: ProductExtensionStatus | null;
  /** true while a background re-read is running (the last status stays shown). */
  readonly revalidating: boolean;
  /** Resolves with the outcome (older callers ignore it; a test double may resolve nothing). */
  refresh: (opts?: SalesNavExtensionAuthRefreshOptions) => Promise<SalesNavExtensionAuthRefreshOutcome | void>;
}

export interface UseSalesNavExtensionAuthOptions {
  probe?: typeof requestProductExtensionStatus;
  /** The bounded re-read schedule (tests pass [] or short delays). Defaults to the bridge's schedule. */
  retryDelaysMs?: readonly number[];
  /** false = do not read on mount (an idle instance: a component that was handed a shared state). */
  autoCheck?: boolean;
}

export function useSalesNavExtensionAuth({ probe = requestProductExtensionStatus, retryDelaysMs, autoCheck = true }: UseSalesNavExtensionAuthOptions = {}): SalesNavExtensionAuth {
  const [status, setStatus] = useState<ProductExtensionStatus | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const lastRef = useRef<ProductExtensionStatus | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async (opts?: SalesNavExtensionAuthRefreshOptions): Promise<SalesNavExtensionAuthRefreshOutcome> => {
    const seq = ++seqRef.current;
    const previous = lastRef.current;
    const background = opts?.background === true && previous !== null;
    if (background) setRevalidating(true); else setStatus(null);
    const show = (s: ProductExtensionStatus) => {
      if (seq !== seqRef.current) return;
      lastRef.current = s;
      setStatus(s);
    };
    let answered = false;
    const counted = async (p: Parameters<typeof probe>[0]) => {
      const s = await probe(p);
      if (s.detected) answered = true;
      return s;
    };
    let final: ProductExtensionStatus = { detected: false };
    // a read that throws must never leave the state on "Checking" forever: it reads as not detected
    try {
      final = await probeProductWithRetry(counted, 'salesnav', previous, show, opts?.delays ?? retryDelaysMs, undefined, opts?.settled);
    } catch { show({ detected: false }); }
    if (seq === seqRef.current) setRevalidating(false);
    return { status: final, answered };
  }, [probe, retryDelaysMs]);

  useEffect(() => { if (autoCheck) void refresh(); }, [autoCheck, refresh]);

  return { status, revalidating, refresh };
}
