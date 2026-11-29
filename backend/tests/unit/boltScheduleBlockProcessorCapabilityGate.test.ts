/**
 * BOLT-CAP-1 sink gate on processBlockSchedule.
 * Harness copied from boltScheduleBlockProcessorCharacterization.test.ts (lines 24-141).
 */

type Row = Record<string, unknown>;

const scheduledPostInserts: Row[] = [];
const planUpdates: Array<{ id: string; payload: Row }> = [];
const blogInserts: Row[] = [];
const enqueueCalls: Row[] = [];
const drops: Array<{ reason: string; count: number }> = [];
let insertCounter = 0;

jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      if (table === 'scheduled_posts') {
        return {
          insert: (payload: Row) => {
            scheduledPostInserts.push(payload);
            insertCounter += 1;
            return { select: () => ({ maybeSingle: async () => ({ data: { id: `sp-${insertCounter}` }, error: null }) }) };
          },
        };
      }
      if (table === 'daily_content_plans') {
        return {
          update: (payload: Row) => ({
            eq: (_col: string, id: string) => {
              planUpdates.push({ id, payload });
              return Promise.resolve({ error: null });
            },
          }),
        };
      }
      if (table === 'blogs') {
        return { insert: async (payload: Row) => { blogInserts.push(payload); return { error: null }; } };
      }
      if (table === 'campaigns') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { company_id: 'co-1' } }) }) }),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  },
}));

jest.mock('../../scheduler/schedulerService', () => ({
  enqueueScheduledPostAt: jest.fn(async (...args: unknown[]) => { enqueueCalls.push({ args }); }),
}));

jest.mock('../../services/contentGenerationPipeline', () => ({
  generateMasterContentFromIntent: jest.fn(async () => ({
    id: 'master-gen',
    generated_at: '2026-07-12T00:00:00.000Z',
    content: 'Generated master body with a hook and a CTA.',
    generation_status: 'generated',
    generation_source: 'ai',
  })),
  buildPlatformVariantsFromMaster: jest.fn(async () => ([
    {
      platform: 'linkedin',
      content_type: 'post',
      generated_content: 'LinkedIn-native variant body.',
      generation_status: 'generated',
    },
  ])),
}));

jest.mock('../../services/creator/governanceItemEnricher', () => ({
  enrichItemWithGovernance: jest.fn(async (item: unknown) => item),
}));

jest.mock('../../services/campaign/plannerMetrics', () => ({
  emitPlannerDrop: jest.fn((reason: string, count: number) => { drops.push({ reason, count }); }),
  emitLifecycleTransition: jest.fn(),
}));

import { processBlockSchedule } from '../../services/boltScheduleBlockProcessor';
import { makeScheduledPostIdempotencyKey } from '../../services/boltScheduleIdempotency';
import {
  generateMasterContentFromIntent,
  buildPlatformVariantsFromMaster,
} from '../../services/contentGenerationPipeline';

const mockedMaster = generateMasterContentFromIntent as jest.Mock;
const mockedVariants = buildPlatformVariantsFromMaster as jest.Mock;

const CAMPAIGN = { start_date: '2099-01-04', user_id: 'user-1', company_id: 'co-1' };
const ACCOUNTS = new Map([['linkedin', 'acct-li'], ['x', 'acct-x']]);
const normalize = (p: string) => (['linkedin', 'x', 'twitter'].includes(p) ? (p === 'twitter' ? 'x' : p) : null);

const row = (over: Row = {}): Row => ({
  id: `row-${Math.random().toString(36).slice(2, 8)}`,
  campaign_id: 'camp-1',
  week_number: 1,
  day_of_week: 'Monday',
  date: '2099-01-04', // far future → schedule floor never rewrites it
  platform: 'linkedin',
  content_type: 'post',
  title: 'Kickoff topic',
  topic: 'Kickoff topic',
  scheduled_time: '09:00',
  content: JSON.stringify({ execution_id: 'ex-1', topic: 'Kickoff topic' }),
  ...over,
});

const run = (rows: Row[]) =>
  processBlockSchedule('camp-1', rows as never, CAMPAIGN, ACCOUNTS, normalize, {});

beforeEach(() => {
  scheduledPostInserts.length = 0;
  planUpdates.length = 0;
  blogInserts.length = 0;
  enqueueCalls.length = 0;
  drops.length = 0;
  insertCounter = 0;
  mockedMaster.mockClear();
  mockedVariants.mockClear();
});

// ───────────────────────────────────────────────────────────────────────────
// BOLT-CAP-1 sink gate — processBlockSchedule must never insert a
// (platform, content_type) pair the canonical capability authority refuses.
// (Harness above copied verbatim from boltScheduleBlockProcessorCharacterization.)
// ───────────────────────────────────────────────────────────────────────────
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';

const ACCOUNTS_CAP = new Map([['linkedin', 'acct-li'], ['x', 'acct-x'], ['instagram', 'acct-ig'], ['reddit', 'acct-rd']]);
const normalizeCap = (p: string) =>
  (['linkedin', 'x', 'twitter', 'instagram', 'reddit'].includes(p) ? (p === 'twitter' ? 'x' : p) : null);
const runCap = (rows: Row[], campaign: Row = CAMPAIGN as unknown as Row, accounts = ACCOUNTS_CAP) =>
  processBlockSchedule('camp-1', rows as never, campaign as never, accounts, normalizeCap, {}) as Promise<any>;

describe('BOLT-CAP-1 — premises', () => {
  test('pairs used below', () => {
    expect(isValidPlatformFormatPair('instagram', 'post')).toBe(false);
    expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('linkedin', 'post')).toBe(true);
    expect(isValidPlatformFormatPair('x', 'post')).toBe(true);
  });
});

describe('BOLT-CAP-1 — processBlockSchedule sink gate', () => {
  test('an unsupported pair reaching the sink is refused: nothing inserted, reported per row', async () => {
    const r = row({ id: 'row-ig', platform: 'instagram', content_type: 'post' });
    const result = await runCap([r]);
    expect(scheduledPostInserts).toHaveLength(0);
    expect(enqueueCalls).toHaveLength(0);
    expect(result.scheduled_count).toBe(0);
    expect(result.skipped_platforms).toContain('instagram');
    expect(result.activity_results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'skipped', platforms: ['instagram'], error: expect.stringMatching(/^capability_unsupported/) }),
    ]));
    expect(drops).toEqual(expect.arrayContaining([{ reason: 'platform_blocked', count: 1 }]));
  });

  test('a card mixing supported + unsupported rows: supported schedules, unsupported refused, never rerouted', async () => {
    const li = row({ id: 'row-li', platform: 'linkedin', content_type: 'post' });
    const ig = row({ id: 'row-ig2', platform: 'instagram', content_type: 'post' });
    const result = await runCap([li, ig]);
    expect(scheduledPostInserts).toHaveLength(1);
    expect(scheduledPostInserts[0]).toMatchObject({ platform: 'linkedin', content_type: 'post' });
    expect(scheduledPostInserts.some((p) => p.platform === 'instagram')).toBe(false);
    const statuses = result.activity_results.map((a: any) => a.status).sort();
    expect(statuses).toEqual(['skipped', 'succeeded']);
  });

  test('supported pairs schedule (control): linkedin post + x post', async () => {
    const li = row({ id: 'row-li3', platform: 'linkedin', content_type: 'post' });
    const x = row({ id: 'row-x3', platform: 'x', content_type: 'post' });
    const result = await runCap([li, x]);
    expect(result.scheduled_count).toBe(2);
    expect(scheduledPostInserts.map((p) => p.platform).sort()).toEqual(['linkedin', 'twitter']);
    expect(drops.some((d) => d.reason === 'platform_blocked')).toBe(false);
  });

  test("tenant isolation: tenant A's linkedin account cannot make tenant B's instagram post pass", async () => {
    const campaignA = { ...CAMPAIGN, user_id: 'user-A', company_id: 'co-A' };
    const campaignB = { ...CAMPAIGN, user_id: 'user-B', company_id: 'co-B' };
    const [resA, resB] = await Promise.all([
      runCap([row({ id: 'row-A', platform: 'linkedin', content_type: 'post' })], campaignA as never, new Map([['linkedin', 'acct-A']])),
      runCap([row({ id: 'row-B', platform: 'instagram', content_type: 'post' })], campaignB as never, new Map([['instagram', 'acct-B'], ['linkedin', 'acct-A']])),
    ]);
    expect(resA.scheduled_count).toBe(1);
    expect(resB.scheduled_count).toBe(0);
    expect(scheduledPostInserts).toHaveLength(1);
    expect(scheduledPostInserts[0]).toMatchObject({ user_id: 'user-A', platform: 'linkedin' });
  });
});
