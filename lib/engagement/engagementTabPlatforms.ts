import { ENGAGEMENT_PLATFORMS } from '@/lib/engagementCapabilities';

/**
 * UAT-001: which platform tabs the Engagement Center shows, and which of them are not working connections.
 *
 * LinkedIn is the Engagement Center's primary platform, so it ALWAYS has a tab - connected, needing reconnection
 * (the provider rejected the saved sign-in), or not connected at all - and never silently disappears. A tab that
 * is not a working connection is labelled. When the platform read failed, LinkedIn's state is unknown, so it is not
 * labelled "not connected" (the page shows the load error instead).
 */
export type EngagementTabConnectionState = 'reconnect' | 'not_connected' | 'supported_not_connected' | 'connected_no_inbox';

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
const REGISTRY_TAB_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS.filter((p) => !ENGAGEMENT_PLATFORMS_NOT_CONFIGURED.has(p));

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
}): { slugs: string[]; state: Record<string, EngagementTabConnectionState> } {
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
      if (!connected.has(slug) && !state[slug]) state[slug] = 'supported_not_connected';
    }
  }
  for (const slug of input.connected) {
    if (!INBOX_CAPABLE_PLATFORMS.has(slug)) state[slug] = 'connected_no_inbox';
  }
  return { slugs, state };
}
