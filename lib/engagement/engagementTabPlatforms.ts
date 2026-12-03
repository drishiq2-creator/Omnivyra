import { VERIFIED_ENGAGEMENT_PLATFORMS } from '@/lib/engagementCapabilities';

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
 * UAT-05 / UAT-06 (owner 2026-12-03): the tabs are reconciled with the canonical registry
 * (lib/engagementCapabilities.ts VERIFIED_ENGAGEMENT_PLATFORMS: platforms with at least one verified reply / like / DM
 * action - LinkedIn, Facebook, Instagram, X, YouTube, Reddit) AND the company's real connected accounts:
 *   - a registry platform with no connected account gets a tab labelled "Not connected"
 *     ('supported_not_connected'). The page offers NO connect action for it (only the always-shown platform's
 *     'not_connected' feeds the Connect notice), because the Engagement Center cannot vouch for that platform's
 *     connect flow;
 *   - a connected platform OUTSIDE the registry (Pinterest, TikTok, Threads, WhatsApp: no verified inbox action)
 *     keeps its tab but is labelled 'connected_no_inbox', so it never reads as a working inbox;
 *   - a platform that is neither connected nor in the registry (e.g. TikTok) gets no tab.
 * When the platform read failed nothing is labelled "not connected" (the page shows the load error instead).
 */
const REGISTRY_INBOX_PLATFORMS: ReadonlySet<string> = new Set(VERIFIED_ENGAGEMENT_PLATFORMS);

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
  const registry = readFailed ? [] : Array.from(REGISTRY_INBOX_PLATFORMS);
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
    if (!REGISTRY_INBOX_PLATFORMS.has(slug)) state[slug] = 'connected_no_inbox';
  }
  return { slugs, state };
}
