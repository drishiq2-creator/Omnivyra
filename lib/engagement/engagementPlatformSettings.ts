/**
 * Engagement redesign (owner 2026-12-07): every operational / status control of the Engagement Center lives on a
 * per-platform settings page, /settings/integrations/[platform]. /engagement keeps only the inbox.
 *
 * Seven platforms in scope (TikTok excluded). The URL uses the platform's public name ('x'); everything else uses the
 * canonical slug from utils/platformIcons normalizePlatform ('twitter'), the same normaliser as the chips.
 */
import { normalizePlatform } from '@/utils/platformIcons';

export const ENGAGEMENT_SETTINGS_PLATFORMS = ['linkedin', 'twitter', 'facebook', 'instagram', 'youtube', 'reddit', 'pinterest'] as const;
export type EngagementSettingsPlatform = (typeof ENGAGEMENT_SETTINGS_PLATFORMS)[number];

const URL_NAME: Partial<Record<EngagementSettingsPlatform, string>> = { twitter: 'x' };

/** The canonical slug for a route parameter, or null when the platform has no Engagement settings page. */
export function engagementSettingsPlatform(param: unknown): EngagementSettingsPlatform | null {
  if (typeof param !== 'string') return null;
  const slug = normalizePlatform(param);
  return (ENGAGEMENT_SETTINGS_PLATFORMS as readonly string[]).includes(slug) ? (slug as EngagementSettingsPlatform) : null;
}

/** Where a chip's warning dot / "Reconnect platform" points. Null for a platform without a settings page. */
export function engagementSettingsHref(platform: string, anchor?: string): string | null {
  const slug = engagementSettingsPlatform(platform);
  if (!slug) return null;
  return `/settings/integrations/${URL_NAME[slug] ?? slug}${anchor ? `#${anchor}` : ''}`;
}

/**
 * Owner 2026-12-07: where the settings gear next to refresh on /engagement points. A selected platform opens its own
 * page; with "All" selected: LinkedIn when connected, else the first connected in-scope platform (canonical order),
 * else LinkedIn.
 */
export function engagementSettingsTarget(selected: string, connected: readonly string[]): string {
  const own = selected && selected !== 'all' ? engagementSettingsHref(selected) : null;
  if (own) return own;
  const inScope = new Set(connected.map((p) => engagementSettingsPlatform(p)).filter(Boolean));
  const target = inScope.has('linkedin')
    ? 'linkedin'
    : ENGAGEMENT_SETTINGS_PLATFORMS.find((p) => inScope.has(p)) ?? 'linkedin';
  return engagementSettingsHref(target) as string;
}

/** Section anchors of the settings page (a chip's warning dot links to the section that explains it). */
export const ENGAGEMENT_SETTINGS_ANCHORS = Object.freeze({
  connection: 'connection',
  extension: 'browser-extension',
  officialCheck: 'official-api-check',
  readiness: 'readiness',
  browserAssist: 'browser-assist',
  diagnostics: 'diagnostics',
});

/** Where an account is actually connected / reconnected (OAuth). The settings page links there; it never duplicates it. */
export const SOCIAL_ACCOUNTS_HREF = '/social-platforms';

export type PlatformConnectionStatus = 'connected' | 'reconnect' | 'not_connected' | 'unknown';

/**
 * The company's connection state for one platform, from useCompanyIntegrations. A list that was not actually read
 * ('loading' / 'unknown' / an error) is 'unknown' - never "not connected" (read failure is not absence).
 */
export function platformConnectionStatus(input: {
  platform: string;
  connected: ReadonlyArray<{ platform: string }>;
  reconnect: ReadonlyArray<{ platform: string }>;
  listState: 'loading' | 'ready' | 'unknown';
  error: string | null;
}): PlatformConnectionStatus {
  if (input.error || input.listState !== 'ready') return 'unknown';
  const slug = normalizePlatform(input.platform);
  const has = (list: ReadonlyArray<{ platform: string }>) => list.some((i) => normalizePlatform(i.platform) === slug);
  if (has(input.connected)) return 'connected';
  if (has(input.reconnect)) return 'reconnect';
  return 'not_connected';
}
