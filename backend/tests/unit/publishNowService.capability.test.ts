/**
 * Queue / Scheduled publish validation tests (Round 2 Phase 5).
 *
 * publishNowService is the lowest-shared publish orchestration layer used by:
 *   - /api/social/publish (super-admin & user direct publish)
 *   - the queue worker / publishProcessor (scheduled posts firing on cron)
 *   - any future internal caller
 *
 * The capability validation moved INTO publishNowService in Round-2 Phase 2,
 * so this test exercises the lower-layer guarantee: incompatible publishes
 * are rejected at the orchestration layer, before adapter selection.
 */

// UPDATED (E2 D-E2-1): owner decision D-E2-1 disables every content capability
// whose app approval is unverified, so the LIVE registry now executes only
// LinkedIn, X text / thread and blog. This suite tests planner / registry
// MECHANICS, so it runs on a fixture registry built from the same declarations
// and derivation with approval treated as verified (= the ac40eae33 set; see
// backend/tests/helpers/platformCapabilityFixture.ts). The live executable set
// is pinned in the last describe block of this file.
jest.mock('../../../lib/shared/social/platformCapabilities', () =>
  require('../helpers/platformCapabilityFixture').platformCapabilityFixtureModule());

// The suite must load in ANY environment (05): publishNowService pulls config/index.ts, which
// validates env vars at MODULE LOAD and throws without them - the suite then "failed to run" and
// counted ZERO tests. Hermetic placeholders, only where absent, before the module is required below.
for (const [k, v] of Object.entries({
  SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'x', SUPABASE_SECRET_KEY: 'x',
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'x',
  REDIS_URL: 'redis://127.0.0.1:6379', OPENAI_API_KEY: 'sk-ci-hermetic-placeholder', ENCRYPTION_KEY: require('crypto').randomBytes(32).toString('hex'),
})) process.env[k] ??= v;

jest.mock('../../db/queries', () => ({
  getScheduledPost: jest.fn(),
  updateScheduledPostOnPublish: jest.fn(),
  // As the real one answers: a moved row. (A bare jest.fn() answered undefined, which the real one never does.)
  updateScheduledPostOnFailure: jest.fn(async () => ({ applied: true })),
  // Post-level claim protocol (#151): the call-started marker and the
  // uncertain-outcome record. The marker lands, so the adapter is reachable.
  markScheduledPostPlatformCallStarted: jest.fn(async () => true),
  markScheduledPostOutcomeUncertain: jest.fn(async () => true),
}));
jest.mock('../../adapters/platformAdapter', () => ({
  publishToPlatform: jest.fn(),
}));
// A chainable write builder: every filtered UPDATE (the post-level claim's
// compare-and-set included) matches the one post, so publishNow takes the
// claim and reaches capability validation. The previous double only allowed
// `.update().eq()` and could not express the claim at all.
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => {
    const builder: Record<string, unknown> = {};
    for (const m of ['update', 'insert', 'eq', 'neq', 'in', 'is', 'lt', 'lte', 'gt', 'gte', 'select']) {
      builder[m] = () => builder;
    }
    builder.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) =>
      Promise.resolve({ data: [{ id: 'sp-1' }], error: null }).then(ok, err);
    return builder;
  },
}));
jest.mock('../../services/errorRecoveryService', () => ({
  categorizeError: jest.fn(() => ({ code: 'UNKNOWN', message: 'Unknown error', user_message: 'Unknown error' })),
}));
jest.mock('../../services/analyticsService', () => ({ recordPostAnalytics: jest.fn() }));
jest.mock('../../services/activityLogger', () => ({ logActivity: jest.fn() }));
jest.mock('../../services/CampaignCompletionService', () => ({
  checkAndCompleteCampaignIfEligible: jest.fn(),
}));

// require, not import: it must load AFTER the env placeholders above (an import would be hoisted).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { publishNow } = require('../../services/publishNowService') as typeof import('../../services/publishNowService');
import { getScheduledPost, updateScheduledPostOnFailure } from '../../db/queries';
import { publishToPlatform } from '../../adapters/platformAdapter';

const mockedGetScheduledPost = getScheduledPost as jest.MockedFunction<typeof getScheduledPost>;
const mockedPublishToPlatform = publishToPlatform as jest.MockedFunction<typeof publishToPlatform>;
const mockedUpdateOnFailure = updateScheduledPostOnFailure as jest.MockedFunction<typeof updateScheduledPostOnFailure>;

function fakePost(overrides: Partial<Awaited<ReturnType<typeof getScheduledPost>>> = {}) {
  return {
    id: 'sp-1',
    user_id: 'user-1',
    social_account_id: 'acct-1',
    platform: 'instagram',
    content_type: 'post',
    content: 'Hello world',
    hashtags: [],
    media_urls: [],
    scheduled_for: new Date().toISOString(),
    // A status the scheduled_posts CHECK constraint allows AND the post-level
    // claim accepts ('PENDING' is neither: the claim refused it, so every
    // test here stopped at 'not_claimable' before capability validation).
    status: 'scheduled',
    error_code: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  } as Awaited<ReturnType<typeof getScheduledPost>>;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('publishNowService — capability validation (queue/scheduled path)', () => {
  test('Instagram + text-only post is rejected BEFORE adapter is called', async () => {
    mockedGetScheduledPost.mockResolvedValue(fakePost({ platform: 'instagram', content_type: 'post', media_urls: [] }));

    const result = await publishNow({
      scheduled_post_id: 'sp-1',
      social_account_id: 'acct-1',
      user_id: 'user-1',
      publish_source: 'queue',
    });

    expect(result.status).toBe('FAILED');
    // Rejected by capability validation, not by the post-level claim.
    expect(result.suppressed).toBeUndefined();
    expect(result.refusal).toBeUndefined();
    expect(mockedPublishToPlatform).not.toHaveBeenCalled();
    expect(mockedUpdateOnFailure).toHaveBeenCalled();
    // The failure message comes from the validator/registry, not the adapter.
    expect(result.message).toMatch(/instagram|media/i);
  });

  test('Instagram + image post WITH media reaches the adapter', async () => {
    mockedGetScheduledPost.mockResolvedValue(
      fakePost({
        platform: 'instagram',
        // A single image. This fixture used 'carousel', which Instagram no
        // longer supports (owner decision 2026-09-18, 0d788feb) — pinned by
        // the carousel test below.
        content_type: 'image',
        media_urls: ['https://example.com/photo.jpg'],
      }),
    );
    mockedPublishToPlatform.mockResolvedValue({
      success: true,
      platform_post_id: 'ig-xyz',
      post_url: 'https://www.instagram.com/p/xyz',
      published_at: new Date(),
    });

    const result = await publishNow({
      scheduled_post_id: 'sp-1',
      social_account_id: 'acct-1',
      user_id: 'user-1',
      publish_source: 'queue',
    });

    expect(result.status).toBe('PUBLISHED');
    expect(mockedPublishToPlatform).toHaveBeenCalledTimes(1);
  });

  test('Instagram + carousel WITH media is rejected BEFORE the adapter (owner decision 2026-09-18)', async () => {
    mockedGetScheduledPost.mockResolvedValue(
      fakePost({
        platform: 'instagram',
        content_type: 'carousel',
        media_urls: ['https://example.com/photo.jpg'],
      }),
    );

    const result = await publishNow({
      scheduled_post_id: 'sp-1',
      social_account_id: 'acct-1',
      user_id: 'user-1',
      publish_source: 'queue',
    });

    expect(result.status).toBe('FAILED');
    expect(result.suppressed).toBeUndefined();
    expect(mockedPublishToPlatform).not.toHaveBeenCalled();
    expect(mockedUpdateOnFailure).toHaveBeenCalled();
    expect(result.message).toMatch(/carousel/i);
  });

  test('LinkedIn + text post passes validation and reaches the adapter', async () => {
    mockedGetScheduledPost.mockResolvedValue(fakePost({ platform: 'linkedin', content_type: 'post' }));
    mockedPublishToPlatform.mockResolvedValue({
      success: true,
      platform_post_id: 'li-1',
      post_url: 'https://www.linkedin.com/p/1',
      published_at: new Date(),
    });

    const result = await publishNow({
      scheduled_post_id: 'sp-1',
      social_account_id: 'acct-1',
      user_id: 'user-1',
    });

    expect(result.status).toBe('PUBLISHED');
    expect(mockedPublishToPlatform).toHaveBeenCalledTimes(1);
  });

  test('Unresolved capability (unknown content_type) rejects publish', async () => {
    mockedGetScheduledPost.mockResolvedValue(fakePost({ platform: 'linkedin', content_type: 'mystery-format' }));

    const result = await publishNow({
      scheduled_post_id: 'sp-1',
      social_account_id: 'acct-1',
      user_id: 'user-1',
    });

    expect(result.status).toBe('FAILED');
    // Rejected by capability validation, not by the post-level claim.
    expect(result.suppressed).toBeUndefined();
    expect(result.refusal).toBeUndefined();
    expect(mockedPublishToPlatform).not.toHaveBeenCalled();
  });
});

// UPDATED (E2 D-E2-1): live-registry pin (this suite otherwise runs on the fixture).
describe('E2 D-E2-1 — live content registry pin', () => {
  it('the suite ran on the fixture, and the LIVE executable set is exactly the approval-verified one', () => {
    const fx = require('../helpers/platformCapabilityFixture');
    const mocked = require('../../../lib/shared/social/platformCapabilities');
    expect(fx.executableContent(mocked.PLATFORM_CAPABILITY_REGISTRY)).toEqual([...fx.FIXTURE_EXECUTABLE_CONTENT]);
    expect(fx.executableContent(fx.livePlatformCapabilities().PLATFORM_CAPABILITY_REGISTRY)).toEqual([...fx.LIVE_EXECUTABLE_CONTENT]);
  });
});
