/**
 * Engagement redesign C8 - the chip row model (owner decisions 2026-12-07):
 *   D1 chips = platforms connected by anyone in the company (the integrations list);
 *   D2 LinkedIn keeps a chip with a warning dot when not connected;
 *   D3 no chip for a connected platform whose inbox cannot be read (Pinterest, TikTok, Threads, WhatsApp);
 *   D4 no chip for an unconnected platform (other than LinkedIn);
 *   a parked (reconnect) inbox platform keeps its chip with a dot; the dot links to that platform's settings page;
 *   LinkedIn's dot also covers the extension (not detected / not connected for this company) and server blockers;
 *   a failed / unread platform list claims nothing (no "not connected" dot).
 */
import { buildEngagementChips } from '../../../lib/engagement/engagementChips';

const base = { connected: [] as string[], reconnect: [] as string[], listState: 'ready' as const, readFailed: false };

describe('buildEngagementChips', () => {
  it('D1/D3/D4: connected inbox platforms only, in canonical order, x normalised', () => {
    const chips = buildEngagementChips({ ...base, connected: ['x', 'facebook', 'linkedin', 'pinterest', 'tiktok', 'whatsapp'] });
    expect(chips.map((c) => c.slug)).toEqual(['linkedin', 'twitter', 'facebook']);
    expect(chips.every((c) => c.attention === null)).toBe(true);
  });

  it('D2: LinkedIn not connected keeps a chip with a dot to its settings connection section', () => {
    const chips = buildEngagementChips({ ...base, connected: ['youtube'] });
    expect(chips.map((c) => c.slug)).toEqual(['linkedin', 'youtube']);
    expect(chips[0].attention).toEqual({ reason: 'not_connected', href: '/settings/integrations/linkedin#connection' });
    // control: connected LinkedIn has no dot
    expect(buildEngagementChips({ ...base, connected: ['linkedin'] })[0].attention).toBeNull();
  });

  it('a parked inbox platform keeps its chip with a reconnect dot; a parked no-inbox platform gets none', () => {
    const chips = buildEngagementChips({ ...base, connected: ['linkedin'], reconnect: ['instagram', 'pinterest'] });
    expect(chips.map((c) => c.slug)).toEqual(['linkedin', 'instagram']);
    expect(chips[1].attention).toEqual({ reason: 'reconnect', href: '/settings/integrations/instagram#connection' });
  });

  it('connected by one member and parked for another = connected (no dot)', () => {
    const chips = buildEngagementChips({ ...base, connected: ['linkedin'], reconnect: ['linkedin'] });
    expect(chips[0].attention).toBeNull();
  });

  it('LinkedIn extension and blocker attention, in priority order, only when connected', () => {
    const on = (linkedIn: Parameters<typeof buildEngagementChips>[0]['linkedIn']) =>
      buildEngagementChips({ ...base, connected: ['linkedin'], linkedIn })[0].attention;
    expect(on({ extension: 'not_detected', blockers: 0 })).toEqual({ reason: 'extension_not_detected', href: '/settings/integrations/linkedin#browser-extension' });
    expect(on({ extension: 'not_connected', blockers: 2 })).toEqual({ reason: 'extension_not_connected', href: '/settings/integrations/linkedin#browser-extension' });
    expect(on({ extension: 'connected', blockers: 2 })).toEqual({ reason: 'blockers', href: '/settings/integrations/linkedin#readiness' });
    expect(on({ extension: 'unknown', blockers: 0 })).toBeNull();
    expect(on({ extension: 'connected', blockers: 0 })).toBeNull();
    // not connected outranks the extension
    expect(buildEngagementChips({ ...base, connected: [], linkedIn: { extension: 'not_connected', blockers: 1 } })[0].attention?.reason).toBe('not_connected');
  });

  it('a failed or unread platform list: LinkedIn chip without a "not connected" dot', () => {
    for (const input of [{ ...base, readFailed: true }, { ...base, listState: 'loading' as const }, { ...base, listState: 'unknown' as const }]) {
      const chips = buildEngagementChips(input);
      expect(chips.map((c) => c.slug)).toEqual(['linkedin']);
      expect(chips[0].attention).toBeNull();
    }
  });
});

describe('engagementSettingsTarget (owner 2026-12-07: the gear next to refresh)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { engagementSettingsTarget } = require('../../../lib/engagement/engagementPlatformSettings');
  it('a selected platform opens its own settings (x keeps its public URL name)', () => {
    expect(engagementSettingsTarget('twitter', ['linkedin'])).toBe('/settings/integrations/x');
    expect(engagementSettingsTarget('youtube', [])).toBe('/settings/integrations/youtube');
  });
  it('All: LinkedIn when connected', () => {
    expect(engagementSettingsTarget('all', ['reddit', 'linkedin'])).toBe('/settings/integrations/linkedin');
  });
  it('All, LinkedIn not connected: the first connected in-scope platform (canonical order)', () => {
    expect(engagementSettingsTarget('all', ['tiktok', 'reddit', 'x'])).toBe('/settings/integrations/x');
  });
  it('All, nothing in scope connected: LinkedIn', () => {
    expect(engagementSettingsTarget('all', ['tiktok'])).toBe('/settings/integrations/linkedin');
    expect(engagementSettingsTarget('all', [])).toBe('/settings/integrations/linkedin');
  });
});
