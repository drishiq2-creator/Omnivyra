/**
 * UAT-001: which platform tabs the Engagement Center shows, and which of them are not working connections.
 *
 * LinkedIn is the Engagement Center's primary platform, so it ALWAYS has a tab - connected, needing reconnection
 * (the provider rejected the saved sign-in), or not connected at all - and never silently disappears. A tab that
 * is not a working connection is labelled. When the platform read failed, LinkedIn's state is unknown, so it is not
 * labelled "not connected" (the page shows the load error instead).
 */
export type EngagementTabConnectionState = 'reconnect' | 'not_connected';

export const ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS = ['linkedin'] as const;

export function buildEngagementTabPlatforms(input: {
  connected: string[];
  reconnect: string[];
  readFailed: boolean;
}): { slugs: string[]; state: Record<string, EngagementTabConnectionState> } {
  const connected = new Set(input.connected);
  const slugs = Array.from(new Set([...input.connected, ...input.reconnect, ...ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS]));
  const state: Record<string, EngagementTabConnectionState> = {};
  for (const slug of input.reconnect) if (!connected.has(slug)) state[slug] = 'reconnect';
  if (!input.readFailed) {
    for (const slug of ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS) {
      if (!connected.has(slug) && !state[slug]) state[slug] = 'not_connected';
    }
  }
  return { slugs, state };
}
