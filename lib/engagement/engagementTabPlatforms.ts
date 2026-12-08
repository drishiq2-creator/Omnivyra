/**
 * The platform facts behind the /engagement chip row (lib/engagement/engagementChips.ts).
 *
 * The UAT-001 / UAT-05 tab builder (buildEngagementTabPlatforms) and the PlatformTabs component it fed were removed
 * after the Engagement redesign (owner 2026-12-07): the chip row replaced them. What the chips still need:
 *
 *   ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS  LinkedIn is the primary platform: it always has a chip (D2, UAT-001 - it never
 *                                      silently disappears), with a warning dot when it is not connected;
 *   INBOX_CAPABLE_PLATFORMS            the platforms the Engagement inbox can actually READ today: the platforms with a
 *                                      comment normaliser in backend/services/engagementIngestionService.ts (parity
 *                                      pinned in uatE05EngagementTabsRegistry). A connected platform outside it
 *                                      (Pinterest, TikTok, Threads, WhatsApp) gets no chip (D3).
 */
export const ALWAYS_SHOWN_ENGAGEMENT_PLATFORMS = ['linkedin'] as const;

export const INBOX_CAPABLE_PLATFORMS: ReadonlySet<string> = new Set(['linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'reddit']);
