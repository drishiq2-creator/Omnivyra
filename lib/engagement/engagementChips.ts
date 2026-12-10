/**
 * Engagement redesign C8 (owner decisions 2026-12-07): the chip row on /engagement. "All" is added by the component.
 *   D1 chips = platforms connected by anyone in the company (useCompanyIntegrations, company-wide);
 *   D2 LinkedIn always has a chip, with a warning dot when not connected (UAT-001: it never silently disappears);
 *   D3 no chip for a connected platform whose inbox cannot be read (INBOX_CAPABLE_PLATFORMS);
 *   D4 no chip for an unconnected platform other than LinkedIn.
 * A parked account (the provider stopped accepting the sign-in) keeps its chip with a dot. A dot links to that
 * platform's settings page section. A list that was not actually read claims nothing ("not connected" needs a read).
 */
import { ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS, INBOX_CAPABLE_PLATFORMS } from '@/lib/engagement/engagementTabPlatforms';
import { chipSlug } from '@/lib/engagement/platformChipCounts';
import { ENGAGEMENT_SETTINGS_ANCHORS, engagementSettingsHref } from '@/lib/engagement/engagementPlatformSettings';

export const CHIP_ORDER = ['linkedin', 'twitter', 'facebook', 'instagram', 'youtube', 'reddit', 'pinterest'] as const;

export type ChipAttentionReason =
  | 'not_connected' | 'reconnect' | 'extension_not_detected' | 'extension_not_connected' | 'blockers';

export type EngagementChip = {
  slug: string;
  attention: { reason: ChipAttentionReason; href: string } | null;
};

/** What the dot says (title / aria-label). */
export const CHIP_ATTENTION_TEXT: Record<ChipAttentionReason, string> = {
  not_connected: 'Not connected for this company',
  reconnect: 'Needs reconnecting: the platform stopped accepting the saved sign-in',
  extension_not_detected: 'The Omnivyra for LinkedIn extension was not detected in this browser',
  extension_not_connected: 'The Omnivyra for LinkedIn extension is not connected for this company',
  blockers: 'LinkedIn reports blockers',
};

const ANCHOR: Record<ChipAttentionReason, string> = {
  not_connected: ENGAGEMENT_SETTINGS_ANCHORS.connection,
  reconnect: ENGAGEMENT_SETTINGS_ANCHORS.connection,
  extension_not_detected: ENGAGEMENT_SETTINGS_ANCHORS.extension,
  extension_not_connected: ENGAGEMENT_SETTINGS_ANCHORS.extension,
  blockers: ENGAGEMENT_SETTINGS_ANCHORS.readiness,
};

export function buildEngagementChips(input: {
  connected: string[];
  reconnect: string[];
  listState: 'loading' | 'ready' | 'unknown';
  readFailed: boolean;
  /** LinkedIn's own attention signals (from the extension bridge and the LinkedIn overview). */
  linkedIn?: { extension: 'connected' | 'not_connected' | 'not_detected' | 'unknown'; blockers: number };
}): EngagementChip[] {
  const listRead = !input.readFailed && input.listState === 'ready';
  const connected = new Set(input.connected.map(chipSlug).filter(Boolean));
  const reconnect = new Set(input.reconnect.map(chipSlug).filter((s) => s && !connected.has(s)));
  const slugs = new Set<string>(ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS);
  for (const s of connected) if (INBOX_CAPABLE_PLATFORMS.has(s)) slugs.add(s);
  for (const s of reconnect) if (INBOX_CAPABLE_PLATFORMS.has(s)) slugs.add(s);

  const order = (s: string) => {
    const i = (CHIP_ORDER as readonly string[]).indexOf(s);
    return i === -1 ? CHIP_ORDER.length : i;
  };
  const dot = (slug: string, reason: ChipAttentionReason) => {
    const href = engagementSettingsHref(slug, ANCHOR[reason]);
    return href ? { reason, href } : null;
  };

  return Array.from(slugs)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((slug) => {
      let attention: EngagementChip['attention'] = null;
      if (reconnect.has(slug)) attention = dot(slug, 'reconnect');
      else if (listRead && !connected.has(slug)) attention = dot(slug, 'not_connected');
      else if (slug === 'linkedin' && connected.has('linkedin') && input.linkedIn) {
        const { extension, blockers } = input.linkedIn;
        if (extension === 'not_detected') attention = dot(slug, 'extension_not_detected');
        else if (extension === 'not_connected') attention = dot(slug, 'extension_not_connected');
        else if (blockers > 0) attention = dot(slug, 'blockers');
      }
      return { slug, attention };
    });
}
