/**
 * BOLT-CAP-1 sink gate — the creator execution engine's schedule() must never
 * insert a scheduled_posts row for a (platform, creator format) pair the
 * canonical capability authority refuses. The refusal uses the engine's
 * existing failed-result shape (status 'failed' + failure_reason).
 *
 * The gate runs before rendering / contract / readiness checks, so those
 * boundaries are mocked permissively: a supported pair must get PAST the gate
 * (its result, whatever it is, is not a capability refusal).
 */

const scheduledPostInserts: Array<Record<string, unknown>> = [];

jest.mock('@/config', () => ({ config: { OPENAI_API_KEY: 'test-key' }, getValidatedConfig: () => ({}) }));
jest.mock('../../../config', () => ({ config: { OPENAI_API_KEY: 'test-key' } }));
jest.mock('openai', () => jest.fn().mockImplementation(() => ({})));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn((table: string) => {
    const api: any = {
      insert: jest.fn((p: Record<string, unknown>) => {
        if (table === 'scheduled_posts') scheduledPostInserts.push(p);
        return api;
      }),
      select: jest.fn(() => api),
      update: jest.fn(() => api),
      eq: jest.fn(() => api),
      maybeSingle: jest.fn(async () => ({ data: { id: 'sp-1', platform_post_id: null }, error: null })),
      then: (resolve: any, reject: any) => Promise.resolve({ data: null, error: null }).then(resolve, reject),
    };
    return api;
  }),
}));
jest.mock('../../scheduler/schedulerService', () => ({ enqueueScheduledPostAt: jest.fn(async () => 'enqueued') }));
jest.mock('../../services/aiGateway', () => ({ runCompletionWithOperation: jest.fn() }));
jest.mock('../../services/creatorAssetRenderer', () => ({ renderAsset: jest.fn(async () => null) }));
jest.mock('../../services/creatorExecutionContracts', () => ({
  validateCreatorExecutionOutput: jest.fn(() => ({ ok: true, issues: [] })),
  validateCreatorSchedulingContract: jest.fn(() => ({ ok: true, issues: [] })),
}));
jest.mock('../../services/creatorAssetValidationService', () => ({
  validateAssetReadiness: jest.fn(async () => ({ ready: true })),
}));

import { createCreatorExecutionEngine } from '../../services/executionEngines/creatorExecutionEngineRun';
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';

function output(contentType: string, companyId = 'co-1'): any {
  return {
    asset_type: contentType,
    asset_payload: { slides: [], image_url: 'https://cdn.test/a.png' },
    packaging: { caption: 'Caption', hashtags: [], cta: 'Learn more', platform_variants: {} },
    metadata: { content_type: contentType, campaign_id: 'camp-1', company_id: companyId },
  };
}

function row(platform: string, contentType: string, userId = 'user-1'): any {
  return {
    dailyPlanId: `plan-${platform}-${contentType}-${userId}`,
    platform,
    dbPlatform: platform,
    contentType,
    scheduledForIso: '2099-01-15T09:00:00.000Z',
    userId,
    socialAccountId: `acc-${userId}`,
  };
}

const schedule = (platform: string, contentType: string, userId?: string) =>
  createCreatorExecutionEngine()
    .schedule(output(contentType), row(platform, contentType, userId))
    .catch((e: unknown) => ({ thrown: e }) as any);

beforeEach(() => { scheduledPostInserts.length = 0; });

describe('BOLT-CAP-1 — premises', () => {
  test('pairs used below', () => {
    expect(isValidPlatformFormatPair('instagram', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
  });
});

describe('BOLT-CAP-1 — creator execution engine sink gate', () => {
  test.each([
    ['instagram', 'carousel'],
    ['reddit', 'carousel'],
    ['myspace', 'image'],
  ])('unsupported %s:%s is refused with a capability reason and nothing is inserted', async (platform, ct) => {
    const result = await schedule(platform, ct);
    expect(result.status).toBe('failed');
    expect(result.scheduledPostId).toBeNull();
    expect(String(result.failure_reason)).toMatch(/^capability_unsupported/);
    expect(scheduledPostInserts).toHaveLength(0);
  });

  test('supported linkedin:carousel gets past the gate (control)', async () => {
    const result = await schedule('linkedin', 'carousel');
    expect(String(result?.failure_reason ?? '')).not.toMatch(/^capability_unsupported/);
  });

  test("tenant isolation: tenant A's supported row does not let tenant B's unsupported row insert", async () => {
    const [a, b] = await Promise.all([schedule('linkedin', 'carousel', 'user-A'), schedule('instagram', 'carousel', 'user-B')]);
    expect(String(a?.failure_reason ?? '')).not.toMatch(/^capability_unsupported/);
    expect(String(b.failure_reason)).toMatch(/^capability_unsupported/);
    expect(scheduledPostInserts.every((p) => String(p.platform ?? '') !== 'instagram')).toBe(true);
  });
});
