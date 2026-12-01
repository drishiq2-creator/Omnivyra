/**
 * BOLT-CAP-1 — the creator queue bridge is the last point before a rendered
 * BOLT creator row can auto-schedule (auto_schedule_on_render). A
 * (platform, format) pair the canonical capability authority rejects must be
 * refused BEFORE the enqueue side effect; supported pairs enqueue as before.
 */

const enqueueOrThrowMock = jest.fn();

jest.mock('../../middleware/queueBackpressure', () => ({
  enqueueOrThrow: (...args: unknown[]) => enqueueOrThrowMock(...args),
}));
jest.mock('../../queue/contentGenerationQueues', () => ({
  getContentQueue: (name: string) => ({ name }),
  CONTENT_QUEUE_CONFIG: {},
}));
jest.mock('../../queue/bullmqClient', () => ({
  getConnectionConfig: () => ({}),
  getQueuePrefix: () => 'test',
}));
jest.mock('bullmq', () => ({ QueueEvents: jest.fn() }));

import { enqueueBoltCreatorRowExecution, type BoltCreatorRowPayload } from '../../services/creator/boltCreatorQueueBridge';
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';
import { BOLT_ERROR_CODES } from '../../../lib/shared/bolt/boltErrorCodes';

function row(over: Partial<BoltCreatorRowPayload>): BoltCreatorRowPayload {
  return {
    run_id: null,
    campaign_id: 'camp-1',
    company_id: 'company-A',
    user_id: null,
    daily_plan_id: '00000000-0000-0000-0000-000000000001',
    parsed_content: {},
    topic: 't',
    content_type: 'carousel',
    platform: 'linkedin',
    audience: '',
    objective: '',
    summary: '',
    template_id: null,
    max_retries: 1,
    auto_schedule_on_render: true,
    ...over,
  };
}

beforeEach(() => {
  enqueueOrThrowMock.mockReset();
  enqueueOrThrowMock.mockImplementation(async (_q: unknown, _g: unknown, _n: unknown, _d: unknown, opts: any) => ({ id: opts.jobId }));
});

// Supported pairs stay supported under PR #484's D-E2-1 policy too (LinkedIn
// all types; blog writer+image), so these controls hold on both trees.
test('premises: instagram/reddit carousel unsupported, linkedin carousel/image/video + blog image supported', () => {
  expect(isValidPlatformFormatPair('instagram', 'carousel')).toBe(false);
  expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
  expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
  expect(isValidPlatformFormatPair('linkedin', 'image')).toBe(true);
  expect(isValidPlatformFormatPair('linkedin', 'video')).toBe(true);
  expect(isValidPlatformFormatPair('blog', 'image')).toBe(true);
});

test.each([
  ['instagram', 'carousel'],
  ['reddit', 'carousel'],
  ['x', 'slider'],
  ['myspace', 'image'],
  ['linkedin', 'not_a_format'],
])('unsupported %s:%s is refused before enqueue', async (platform, content_type) => {
  await expect(enqueueBoltCreatorRowExecution(row({ platform, content_type }))).rejects.toMatchObject({
    code: BOLT_ERROR_CODES.FORMAT_PLATFORM_INCOMPATIBLE,
  });
  expect(enqueueOrThrowMock).not.toHaveBeenCalled();
});

test.each([
  ['linkedin', 'carousel'],
  ['linkedin', 'image'],
  ['blog', 'image'],
  ['LinkedIn', 'infographic'],
])('supported %s:%s still enqueues (control)', async (platform, content_type) => {
  const handle = await enqueueBoltCreatorRowExecution(row({ platform, content_type }));
  expect(enqueueOrThrowMock).toHaveBeenCalledTimes(1);
  expect(handle.jobId).toBe('bolt-creator-row-00000000-0000-0000-0000-000000000001');
});

test("tenant isolation: tenant A's supported row does not let tenant B's unsupported row through", async () => {
  const results = await Promise.allSettled([
    enqueueBoltCreatorRowExecution(row({ company_id: 'company-A', platform: 'linkedin', daily_plan_id: 'a-row' })),
    enqueueBoltCreatorRowExecution(row({ company_id: 'company-B', platform: 'instagram', daily_plan_id: 'b-row' })),
  ]);
  expect(results[0].status).toBe('fulfilled');
  expect(results[1].status).toBe('rejected');
  expect(enqueueOrThrowMock).toHaveBeenCalledTimes(1);
  expect((enqueueOrThrowMock.mock.calls[0][3] as any).company_id).toBe('company-A');
});
