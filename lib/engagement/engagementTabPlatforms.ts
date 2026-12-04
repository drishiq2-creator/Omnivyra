import { ENGAGEMENT_PLATFORMS } from '@/lib/engagementCapabilities';

/**
 * UAT-001: which platform tabs the Engagement Center shows, and which of them are not working connections.
 *
 * LinkedIn is the Engagement Center's primary platform, so it ALWAYS has a tab - connected, needing reconnection
 * (the provider rejected the saved sign-in), or not connected at all - and never silently disappears. A tab that
 * is not a working connection is labelled. When the platform read failed, LinkedIn's state is unknown, so it is not
 * labelled "not connected" (the page shows the load error instead).
 */
export type EngagementTabConnectionState =
  | 'reconnect' | 'not_connected' | 'supported_not_connected' | 'connected_no_inbox'
  | 'not_yet_verified' | 'unverified_not_connected';

export const ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS = ['linkedin'] as const;

/**
 * UAT-05 / UAT-06 (owner 2026-12-03): the tabs reconcile the canonical platform registry with the company's REAL
 * connected accounts. Two separate questions, deliberately NOT answered by VERIFIED_ENGAGEMENT_PLATFORMS (that set is
 * about app approval - the integration line empties it until approval is evidenced - not about whether an inbox exists):
 *
 *   REGISTRY_TAB_PLATFORMS  which platforms get a tab even without an account: the canonical ENGAGEMENT_PLATFORMS,
 *                           minus ENGAGEMENT_PLATFORMS_NOT_CONFIGURED (TikTok: not configured, owner 2026-12-03).
 *                           A registry platform with no connected account is labelled 'supported_not_connected'
 *                           ("Not connected") and gets NO connect action (only the always-shown platform's
 *                           'not_connected' feeds the page's Connect notice);
 *   INBOX_CAPABLE_PLATFORMS which platforms the Engagement inbox can actually READ today: the platforms with a comment
 *                           normaliser in backend/services/engagementIngestionService.ts (LinkedIn - also the browser
 *                           path - Facebook, Instagram, X, YouTube, Reddit). A connected platform outside it (Pinterest,
 *                           TikTok, Threads, WhatsApp) keeps its tab, labelled 'connected_no_inbox'.
 * A platform neither connected nor in the registry tab set gets no tab. When the platform read failed (or listState is
 * not 'ready') nothing is labelled "not connected" and no registry tab is added.
 */
export const INBOX_CAPABLE_PLATFORMS: ReadonlySet<string> = new Set(['linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'reddit']);
export const ENGAGEMENT_PLATFORMS_NOT_CONFIGURED: ReadonlySet<string> = new Set(['tiktok']);
// G-UAT-D1: a registry tab only for a platform the inbox can read (Pinterest / TikTok get none unless connected).
const REGISTRY_TAB_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS
  .filter((p) => !ENGAGEMENT_PLATFORMS_NOT_CONFIGURED.has(p) && INBOX_CAPABLE_PLATFORMS.has(p));

/**
 * G-UAT-D1 D-W1 (owner decision 2026-12-04, the CAVEAT BADGE): the platforms with a RECORDED successful engagement
 * operation. Source of truth: C:/omnivyra-archive/programme-20261103/completion-20261108/final-20261108/
 * master-parallel-20261128/D-E2-1-APP-APPROVAL-EVIDENCE-20261129.md ("No successful operation has ever been recorded on
 * Facebook, Instagram, YouTube, TikTok, Pinterest, Reddit, Threads or WhatsApp"). A platform is added ONLY by a reviewed
 * one-line change here when D-E2-1 records its first successful operation.
 *
 * Deliberately NOT VERIFIED_ENGAGEMENT_PLATFORMS: on main the capability matrix marks Facebook, Instagram, X, YouTube
 * and Reddit api_verified with no evidence (the badge would never show), and the integration line empties it.
 * An inbox-capable platform outside this list gets "Not yet verified" (connected) or "Not connected · not yet verified"
 * (no account): comments may not be collected until that platform's app approval is confirmed.
 */
export const ENGAGEMENT_OPERATION_EVIDENCED: readonly string[] = Object.freeze(['linkedin']);

/**
 * Whether an UNVERIFIED, not-connected registry tab is offered a Connect action (caveated) or none. ONE switch, pending
 * the Control Tower's answer; `connectable` in the builder's result is the list the page's Connect notice should use.
 * false (today): only the always-shown platform's 'not_connected' is connectable - exactly what InboxDashboard reads.
 */
export const UNVERIFIED_NOT_CONNECTED_KEEPS_CONNECT = false;

export function buildEngagementTabPlatforms(input: {
  connected: string[];
  reconnect: string[];
  readFailed: boolean;
  /**
   * useCompanyIntegrations listState. Only 'ready' (the list was actually read) may produce a "Not connected" badge or
   * a registry tab: 'loading' and 'unknown' are treated like a failed read. Omitted = the caller has no listState
   * (older callers): readFailed alone decides, as before.
   */
  listState?: 'loading' | 'ready' | 'unknown';
  /** Tests only: the evidenced list (defaults to ENGAGEMENT_OPERATION_EVIDENCED). */
  evidenced?: readonly string[];
  /** Tests only: the Connect switch (defaults to UNVERIFIED_NOT_CONNECTED_KEEPS_CONNECT). */
  unverifiedKeepsConnect?: boolean;
}): { slugs: string[]; state: Record<string, EngagementTabConnectionState>; connectable: string[] } {
  const evidenced = new Set(input.evidenced ?? ENGAGEMENT_OPERATION_EVIDENCED);
  const keepsConnect = input.unverifiedKeepsConnect ?? UNVERIFIED_NOT_CONNECTED_KEEPS_CONNECT;
  const readFailed = input.readFailed || (input.listState !== undefined && input.listState !== 'ready');
  const connected = new Set(input.connected);
  const registry = readFailed ? [] : [...REGISTRY_TAB_PLATFORMS];
  const slugs = Array.from(new Set([...input.connected, ...input.reconnect, ...ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS, ...registry]));
  const state: Record<string, EngagementTabConnectionState> = {};
  for (const slug of input.reconnect) if (!connected.has(slug)) state[slug] = 'reconnect';
  if (!readFailed) {
    for (const slug of ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS) {
      if (!connected.has(slug) && !state[slug]) state[slug] = 'not_connected';
    }
    for (const slug of registry) {
      if (!connected.has(slug) && !state[slug]) state[slug] = evidenced.has(slug) ? 'supported_not_connected' : 'unverified_not_connected';
    }
  }
  for (const slug of input.connected) {
    if (!INBOX_CAPABLE_PLATFORMS.has(slug)) state[slug] = 'connected_no_inbox';
    else if (!evidenced.has(slug)) state[slug] = 'not_yet_verified';
  }
  const connectable = Object.keys(state).filter((k) => state[k] === 'not_connected'
    || (keepsConnect && state[k] === 'unverified_not_connected'));
  return { slugs, state, connectable };
}
