import type { RawPost, SearchPostsParams } from './types';
import { searchPosts as instagramSearch } from './instagramConnector';
import { searchPosts as facebookSearch } from './facebookConnector';
import { searchPosts as twitterSearch } from './twitterConnector';
import { searchPosts as redditSearch } from './redditConnector';
import { searchPosts as linkedinSearch } from './linkedinConnector';
import { searchPosts as hackerNewsSearch } from './hackernewsConnector';

const CONNECTORS: Record<string, (params: SearchPostsParams) => Promise<RawPost[]>> = {
  instagram: instagramSearch,
  facebook: facebookSearch,
  twitter: twitterSearch,
  x: twitterSearch,
  reddit: redditSearch,
  linkedin: linkedinSearch,
  hackernews: hackerNewsSearch,
};

const PUBLIC_LISTENING_PLATFORMS = ['twitter', 'reddit', 'hackernews'] as const;

/**
 * PL-212: platforms whose connector has a REAL, authorised source. Empty today: every connector above refuses with
 * LISTENING_CONNECTOR_NOT_IMPLEMENTED (types.ts). A platform is added here only together with its real connector.
 */
const IMPLEMENTED_LISTENING_PLATFORMS: ReadonlySet<string> = new Set<string>([]);

export function isListeningPlatformImplemented(platform: string): boolean {
  return IMPLEMENTED_LISTENING_PLATFORMS.has(String(platform || '').toLowerCase().trim());
}

export type { RawPost, SearchPostsParams };
export { LISTENING_CONNECTOR_NOT_IMPLEMENTED, ListeningConnectorNotImplementedError } from './types';

export function getConnector(platform: string): ((params: SearchPostsParams) => Promise<RawPost[]>) | null {
  const key = String(platform || '').toLowerCase().trim();
  return CONNECTORS[key] ?? null;
}

/** Platforms that can actually be listened to (implemented connectors only). */
export function getSupportedPlatforms(): string[] {
  return Object.keys(CONNECTORS).filter(isListeningPlatformImplemented);
}

export function getPublicListeningPlatforms(): string[] {
  // Never advertise a platform whose connector is not implemented (PL-212).
  return PUBLIC_LISTENING_PLATFORMS.filter((platform) => platform in CONNECTORS && isListeningPlatformImplemented(platform));
}

