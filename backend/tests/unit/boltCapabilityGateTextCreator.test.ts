/**
 * BOLT-CAP-1 — BOLT Text and Creator planning must enforce the canonical
 * capability authority (lib/shared/bolt/contentPlatformAssignment →
 * lib/shared/social/platformCapabilities) BEFORE anything is planned or
 * scheduled, the same way Intelligent Mix already does.
 *
 * Before the fix, Text/Creator only applied FORMAT_EXCLUSIVE_PLATFORMS (which
 * has no carousel / post entry), so e.g. a Creator carousel on Instagram or a
 * Text post on Instagram reached the planner and was refused only at publish.
 *
 * The observable contract is what `runAiPlan` hands to the planner
 * (`collectedPlanningContext.platform_content_requests`), plus the clear
 * refusal when every pair is unsupported. The creator queue bridge (the last
 * in-scope point before a rendered row auto-schedules) is covered too.
 *
 * Pairs are chosen to be UNSUPPORTED ON origin/main d9d047ae8's registry:
 *   instagram: image/video/creator only  → carousel + post unsupported
 *   reddit:    text/writer/image         → carousel unsupported
 *   x:         text/writer/image/video   → carousel unsupported
 * and supported ones as controls: linkedin/facebook carousel, linkedin post,
 * x tweet. The test asserts each premise against the live authority first so
 * a data change (e.g. PR #484) cannot make a case pass for the wrong reason.
 */

const runCampaignAiPlanMock = jest.fn();
const emitPlannerDropMock = jest.fn();

jest.mock('../../services/campaignAiOrchestrator', () => ({
  runCampaignAiPlan: (...args: unknown[]) => runCampaignAiPlanMock(...args),
}));
jest.mock('../../services/strategicMixCapability/strategicMixMigrationFlag', () => ({
  shouldRunPlatform: () => false,
}));
jest.mock('../../services/campaign/plannerMetrics', () => ({
  emitPlannerDrop: (...args: unknown[]) => emitPlannerDropMock(...args),
  emitPlannerRegeneration: jest.fn(),
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: jest.fn(() => { throw new Error('no DB in this test'); }) }));

import { runAiPlan } from '../../services/boltPipelineServiceRunPlan';
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';
import { BoltError, BOLT_ERROR_CODES } from '../../../lib/shared/bolt/boltErrorCodes';

type Req = { platform?: string; content_type?: string; count_per_week?: number };

const CREATOR = { requiresMediaFlow: true, isCombined: false };
const TEXT = { requiresMediaFlow: false, isCombined: false };
const MIX = { requiresMediaFlow: true, isCombined: true };

function payload(executionConfig: Record<string, unknown>): any {
  return {
    sourceStrategicTheme: { title: 'Theme' },
    executionConfig: { campaign_duration: 1, frequency_per_week: 3, ...executionConfig },
  };
}

/** Run the planner stage and return the requests handed to the AI planner. */
async function plannedRequests(
  campaignId: string,
  companyId: string,
  execConfig: Record<string, unknown>,
  platforms: string[],
  mode: { requiresMediaFlow: boolean; isCombined: boolean },
): Promise<Req[]> {
  const before = runCampaignAiPlanMock.mock.calls.length;
  await runAiPlan(`run-${campaignId}`, campaignId, companyId, payload(execConfig), platforms, mode.requiresMediaFlow, mode.isCombined);
  const call = runCampaignAiPlanMock.mock.calls.slice(before).find((c) => (c[0] as any).campaignId === campaignId);
  expect(call).toBeDefined();
  return ((call![0] as any).collectedPlanningContext.platform_content_requests ?? []) as Req[];
}

const pairs = (reqs: Req[]) => reqs.map((r) => `${String(r.platform).toLowerCase()}:${String(r.content_type).toLowerCase()}`).sort();

beforeEach(() => {
  runCampaignAiPlanMock.mockReset();
  runCampaignAiPlanMock.mockResolvedValue({ plan: { weeks: [{ week: 1 }] } });
  emitPlannerDropMock.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  (console.log as jest.Mock).mockRestore?.();
});

describe('premises — the chosen pairs are what the authority says on this tree', () => {
  test('unsupported pairs used below are rejected by the authority', () => {
    expect(isValidPlatformFormatPair('instagram', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('instagram', 'post')).toBe(false);
    expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('x', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('youtube', 'podcast')).toBe(false);
    expect(isValidPlatformFormatPair('myspace', 'post')).toBe(false);
    expect(isValidPlatformFormatPair('instagram', 'pdf')).toBe(false);
    expect(isValidPlatformFormatPair('youtube', 'image')).toBe(false);
  });
  // Supported pairs are chosen to stay supported under PR #484's D-E2-1
  // approval policy too (LinkedIn all types; X text/writer), so these controls
  // hold on both trees.
  test('supported control pairs are accepted by the authority', () => {
    expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
    expect(isValidPlatformFormatPair('linkedin', 'post')).toBe(true);
    expect(isValidPlatformFormatPair('linkedin', 'image')).toBe(true);
    expect(isValidPlatformFormatPair('linkedin', 'pdf')).toBe(true);
    expect(isValidPlatformFormatPair('blog', 'image')).toBe(true);
    expect(isValidPlatformFormatPair('x', 'tweet')).toBe(true);
    expect(isValidPlatformFormatPair('x', 'post')).toBe(true);
  });
});

describe('BOLT Text — unsupported (platform, format) never reaches the planner', () => {
  test('format_frequency post on [linkedin, instagram] plans linkedin only', async () => {
    const reqs = await plannedRequests('c-text-1', 'co-1', { format_frequency: { post: 4 } }, ['linkedin', 'instagram'], TEXT);
    expect(reqs.length).toBeGreaterThan(0);
    expect(pairs(reqs)).toEqual(['linkedin:post']);
    // all 4 posts land on the supported platform — the count is not lost
    expect(reqs.reduce((n, r) => n + Number(r.count_per_week), 0)).toBe(4);
    expect(emitPlannerDropMock).toHaveBeenCalledWith('platform_blocked', 1, 'writer');
  });

  test('caller-supplied platform_content_requests: instagram post is removed', async () => {
    const reqs = await plannedRequests('c-text-2', 'co-1', {
      platform_content_requests: [
        { platform: 'instagram', content_type: 'post', count_per_week: 2 },
        { platform: 'linkedin', content_type: 'post', count_per_week: 2 },
      ],
    }, ['linkedin', 'instagram'], TEXT);
    expect(pairs(reqs)).toEqual(['linkedin:post']);
    expect(emitPlannerDropMock).toHaveBeenCalledWith('platform_blocked', 1, 'writer');
  });

  test('gate judges the PLANNED type: Text coerces instagram image → post, which is refused', async () => {
    const reqs = await plannedRequests('c-text-3', 'co-1', {
      platform_content_requests: [
        { platform: 'instagram', content_type: 'image', count_per_week: 2 },
        { platform: 'linkedin', content_type: 'post', count_per_week: 2 },
      ],
    }, ['linkedin', 'instagram'], TEXT);
    expect(pairs(reqs)).toEqual(['linkedin:post']);
  });

  test('unknown platform fails closed', async () => {
    const reqs = await plannedRequests('c-text-4', 'co-1', {
      platform_content_requests: [
        { platform: 'myspace', content_type: 'post', count_per_week: 2 },
        { platform: 'linkedin', content_type: 'post', count_per_week: 1 },
      ],
    }, ['linkedin', 'myspace'], TEXT);
    expect(pairs(reqs)).toEqual(['linkedin:post']);
  });

  test('supported pairs still plan (control): post on linkedin+x, tweet on x only', async () => {
    const reqs = await plannedRequests('c-text-5', 'co-1', { format_frequency: { post: 2, tweet: 1 } }, ['linkedin', 'x'], TEXT);
    expect(pairs(reqs)).toEqual(['linkedin:post', 'x:post', 'x:tweet']);
  });

  test('a refused pair is reported, not silently lost: linkedin:tweet counts as one platform_blocked', async () => {
    // main dropped linkedin:tweet (X-exclusive) silently; it is now reported.
    await plannedRequests('c-text-5b', 'co-1', { format_frequency: { post: 2, tweet: 1 } }, ['linkedin', 'x'], TEXT);
    expect(emitPlannerDropMock.mock.calls).toEqual([['platform_blocked', 1, 'writer']]);
  });

  test('all dropped → clear FORMAT_PLATFORM_INCOMPATIBLE refusal, planner never called', async () => {
    const p = runAiPlan('run-t6', 'c-text-6', 'co-1', payload({
      platform_content_requests: [{ platform: 'instagram', content_type: 'post', count_per_week: 3 }],
    }), ['instagram'], TEXT.requiresMediaFlow, TEXT.isCombined);
    await expect(p).rejects.toBeInstanceOf(BoltError);
    await expect(p).rejects.toMatchObject({ code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE });
    expect(runCampaignAiPlanMock).not.toHaveBeenCalled();
  });

  test('no format_frequency, only instagram connected → refused (default fallback is gated too)', async () => {
    const p = runAiPlan('run-t7', 'c-text-7', 'co-1', payload({}), ['instagram'], TEXT.requiresMediaFlow, TEXT.isCombined);
    await expect(p).rejects.toMatchObject({ code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE });
    expect(runCampaignAiPlanMock).not.toHaveBeenCalled();
  });
});

describe('BOLT Creator — carousel on a non-supporting platform never reaches the planner', () => {
  test('format_frequency carousel+pdf on [instagram, linkedin]: both formats only on linkedin', async () => {
    const reqs = await plannedRequests('c-cr-1', 'co-1', { format_frequency: { carousel: 3, pdf: 2 } }, ['instagram', 'linkedin'], CREATOR);
    expect(pairs(reqs)).toEqual(['linkedin:carousel', 'linkedin:pdf']);
    // counts are not lost: every requested piece lands on the supported platform
    expect(reqs.filter((r) => r.content_type === 'carousel').reduce((n, r) => n + Number(r.count_per_week), 0)).toBe(3);
    expect(reqs.filter((r) => r.content_type === 'pdf').reduce((n, r) => n + Number(r.count_per_week), 0)).toBe(2);
    // instagram:carousel and instagram:pdf are each reported, never silently lost
    expect(emitPlannerDropMock.mock.calls).toEqual([['platform_blocked', 2, 'creator']]);
  });

  test('caller-supplied requests: reddit + x + instagram carousel removed, linkedin kept', async () => {
    const reqs = await plannedRequests('c-cr-2', 'co-1', {
      platform_content_requests: [
        { platform: 'reddit', content_type: 'carousel', count_per_week: 1 },
        { platform: 'x', content_type: 'carousel', count_per_week: 1 },
        { platform: 'instagram', content_type: 'carousel', count_per_week: 1 },
        { platform: 'linkedin', content_type: 'carousel', count_per_week: 1 },
      ],
    }, ['reddit', 'x', 'instagram', 'linkedin'], CREATOR);
    expect(pairs(reqs)).toEqual(['linkedin:carousel']);
    expect(emitPlannerDropMock).toHaveBeenCalledWith('platform_blocked', 3, 'creator');
  });

  test('format with no resolvable capability (podcast) fails closed', async () => {
    const reqs = await plannedRequests('c-cr-3', 'co-1', { format_frequency: { podcast: 2, image: 1 } }, ['youtube', 'linkedin'], CREATOR);
    expect(reqs.some((r) => r.content_type === 'podcast')).toBe(false);
    expect(pairs(reqs)).toEqual(['linkedin:image']);
  });

  // Uses only pairs supported on both trees (PR #484 disables facebook
  // publishing): carousel on linkedin, image on linkedin + blog.
  test('supported pairs still plan (control): carousel on linkedin, image on linkedin + blog', async () => {
    const reqs = await plannedRequests('c-cr-4', 'co-1', { format_frequency: { carousel: 2, image: 2 } }, ['linkedin', 'blog'], CREATOR);
    expect(pairs(reqs)).toEqual(['blog:image', 'linkedin:carousel', 'linkedin:image']);
    expect(reqs.filter((r) => r.content_type === 'carousel').reduce((n, r) => n + Number(r.count_per_week), 0)).toBe(2);
    expect(reqs.filter((r) => r.content_type === 'image').reduce((n, r) => n + Number(r.count_per_week), 0)).toBe(2);
  });

  test('all dropped (carousel, instagram only) → clear refusal, never rerouted to a default type', async () => {
    const p = runAiPlan('run-c5', 'c-cr-5', 'co-1', payload({ format_frequency: { carousel: 3 } }), ['instagram'], CREATOR.requiresMediaFlow, CREATOR.isCombined);
    await expect(p).rejects.toMatchObject({
      code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE,
      details: expect.objectContaining({
        mode: 'creator',
        pairs_refused: 1,
        refused_pairs: [{ platform: 'instagram', content_type: 'carousel', stage: 'format_derivation' }],
      }),
    });
    expect(runCampaignAiPlanMock).not.toHaveBeenCalled();
    expect(emitPlannerDropMock).toHaveBeenCalledWith('platform_blocked', 1, 'creator');
  });
});

describe('tenant isolation — validation uses only the requesting tenant\'s connections', () => {
  test("tenant A's linkedin connection cannot make tenant B's instagram carousel pass", async () => {
    // Interleave both tenants concurrently so any shared/module state would leak.
    const execA = { format_frequency: { carousel: 2 } };
    const execB = { format_frequency: { carousel: 2 } };
    const [resA, resB] = await Promise.allSettled([
      plannedRequests('c-tenA', 'company-A', execA, ['linkedin', 'instagram'], CREATOR),
      runAiPlan('run-tenB', 'c-tenB', 'company-B', payload(execB), ['instagram'], CREATOR.requiresMediaFlow, CREATOR.isCombined),
    ]);
    expect(resA.status).toBe('fulfilled');
    expect(pairs((resA as PromiseFulfilledResult<Req[]>).value)).toEqual(['linkedin:carousel']);
    expect(resB.status).toBe('rejected');
    expect((resB as PromiseRejectedResult).reason).toMatchObject({ code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE });
    // B never reached the planner — and A's call is the only one, for A.
    const campaigns = runCampaignAiPlanMock.mock.calls.map((c) => (c[0] as any).campaignId);
    expect(campaigns).toEqual(['c-tenA']);

    // Sequential order too: B after A still refused; A after B still linkedin-only.
    await expect(
      runAiPlan('run-tenB2', 'c-tenB2', 'company-B', payload(execB), ['instagram'], true, false),
    ).rejects.toMatchObject({ code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE });
    const again = await plannedRequests('c-tenA2', 'company-A', execA, ['linkedin', 'instagram'], CREATOR);
    expect(pairs(again)).toEqual(['linkedin:carousel']);
  });

  test("tenant B's request naming a platform B did not connect is still judged on the pair only, never widened by A", async () => {
    await plannedRequests('c-tenA3', 'company-A', { format_frequency: { carousel: 1 } }, ['linkedin'], CREATOR);
    // B connected only X: its carousel is refused (x:carousel unsupported) and
    // only its own supported x:tweet remains; A's linkedin never appears for B.
    const reqsB = await plannedRequests('c-tenB3', 'company-B', { format_frequency: { carousel: 1, tweet: 1 } }, ['x'], CREATOR);
    expect(pairs(reqsB)).toEqual(['x:tweet']);
  });
});

describe('Intelligent Mix — unchanged (control)', () => {
  test('combined carousel on [instagram, linkedin] keeps its existing behaviour', async () => {
    const reqs = await plannedRequests('c-mix-1', 'co-1', { format_frequency: { carousel: 2 } }, ['instagram', 'linkedin'], MIX);
    expect(pairs(reqs)).toEqual(['linkedin:carousel']);
  });
  test('combined podcast keeps the legacy fall-through (not newly dropped)', async () => {
    const reqs = await plannedRequests('c-mix-2', 'co-1', { format_frequency: { podcast: 1 } }, ['youtube'], MIX);
    expect(pairs(reqs)).toEqual(['youtube:podcast']);
  });
});
