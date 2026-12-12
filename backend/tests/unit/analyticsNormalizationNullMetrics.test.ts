/**
 * G F3 (26c4e0d7b, CT 12-12): content_analytics.impressions / views are integer, nullable, DEFAULT 0 in PROD. When a
 * metric is "not measured" the upsert must carry an EXPLICIT null for that column. An omitted key would let the
 * column default write 0, i.e. a false zero.
 */
const captured: Array<Record<string, unknown>> = [];
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => ({
    upsert: async (payload: Record<string, unknown>) => { captured.push(payload); return { error: null }; },
  }),
}));
import { upsertPostAnalytics } from '../../services/analyticsNormalizationService';

const base = { platform_post_id: 'ig-media-9', likes: 3, comments: 1, shares: 0, saves: 0, reactions: 0, reach: 10, raw: {} };

describe('upsertPostAnalytics: not-measured metrics are an explicit null in the row', () => {
  beforeEach(() => { captured.length = 0; });

  it('impressions null and views null are sent as explicit nulls (keys present), not omitted', async () => {
    await upsertPostAnalytics({ scheduled_post_id: 'sp-1', platform: 'instagram', analytics_date: '2026-12-12', metrics: { ...base, views: null, impressions: null } });
    expect(captured).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(captured[0], 'impressions')).toBe(true);
    expect(captured[0].impressions).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(captured[0], 'views')).toBe(true);
    expect(captured[0].views).toBeNull();
  });

  it('the engagement rate does not depend on views / impressions (no NaN from a null)', async () => {
    await upsertPostAnalytics({ scheduled_post_id: 'sp-1', platform: 'instagram', analytics_date: '2026-12-12', metrics: { ...base, views: null, impressions: null } });
    expect(Number.isFinite(captured[0].engagement_rate as number)).toBe(true);
    expect(captured[0].engagement_rate).toBe(40);   // (3 + 1) / 10 * 100
  });

  it('CONTROL: measured values pass through unchanged', async () => {
    await upsertPostAnalytics({ scheduled_post_id: 'sp-1', platform: 'facebook', analytics_date: '2026-12-12', metrics: { ...base, views: 7, impressions: 40 } });
    expect(captured[0]).toMatchObject({ views: 7, impressions: 40 });
  });
});
