/**
 * BOLT-CAP-1 sink gate on scheduleCreatorAttachmentPost.
 * Harness copied from creatorPostUploadSchedule.test.ts (lines 14-120).
 */

const captured = {
  inserts: [] as Array<{ table: string; payload: Record<string, any> }>,
  updates: [] as Array<{ table: string; payload: Record<string, any> }>,
};

type DbState = {
  daily_content_plans_row: any;
  campaign_row: any;
  company_user_row: any;
  social_accounts_rows: any[];
  scheduled_posts_insert: { data: any; error: any };
  scheduled_posts_existing: { data: any; error: any };
};

let dbState: DbState;

function resetDbState() {
  dbState = {
    daily_content_plans_row: null,
    campaign_row: { id: 'campaign-1', user_id: 'user-1', company_id: 'company-1' },
    company_user_row: { user_id: 'user-1' },
    social_accounts_rows: [{ id: 'acc-1', platform: 'instagram' }],
    scheduled_posts_insert: { data: { id: 'sp-1' }, error: null },
    scheduled_posts_existing: { data: { id: 'sp-existing' }, error: null },
  };
}

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn((table: string) => {
    let mode: 'select' | 'insert' | 'update' | null = null;
    let insertPayload: Record<string, any> | null = null;
    let updatePayload: Record<string, any> | null = null;

    const resolveResult = () => {
      if (mode === 'insert') {
        captured.inserts.push({ table, payload: insertPayload! });
        return dbState.scheduled_posts_insert;
      }
      if (mode === 'update') {
        captured.updates.push({ table, payload: updatePayload! });
        return { data: null, error: null };
      }
      // select
      if (table === 'daily_content_plans') return { data: dbState.daily_content_plans_row, error: null };
      if (table === 'campaigns') return { data: dbState.campaign_row, error: null };
      if (table === 'user_company_roles') return { data: dbState.company_user_row, error: null };
      if (table === 'social_accounts') return { data: dbState.social_accounts_rows, error: null };
      if (table === 'scheduled_posts') return dbState.scheduled_posts_existing;
      return { data: null, error: null };
    };

    const api: any = {
      select: jest.fn((_cols?: string) => { if (mode === null) mode = 'select'; return api; }),
      insert: jest.fn((p: Record<string, any>) => { mode = 'insert'; insertPayload = p; return api; }),
      update: jest.fn((p: Record<string, any>) => { mode = 'update'; updatePayload = p; return api; }),
      eq: jest.fn(() => api),
      or: jest.fn(() => api),
      is: jest.fn(() => api),
      limit: jest.fn(() => api),
      maybeSingle: jest.fn(async () => resolveResult()),
      then: (resolve: any, reject: any) => Promise.resolve(resolveResult()).then(resolve, reject),
    };
    return api;
  }),
}));

type EnqueueArgs = Parameters<typeof import('../../scheduler/schedulerService')['enqueueScheduledPostAt']>;
const enqueueMock = jest.fn(async (..._a: EnqueueArgs) => 'enqueued');
jest.mock('../../scheduler/schedulerService', () => ({
  enqueueScheduledPostAt: (...args: EnqueueArgs) => enqueueMock(...args),
}));

jest.mock('../../services/platformIntelligenceService', () => ({
  listPlatformCatalog: jest.fn(async () => ({ platforms: [{ canonical_key: 'instagram' }, { canonical_key: 'linkedin' }] })),
  getPlatformRules: jest.fn(async () => ({ content_rules: [] })),
}));

import {
  scheduleCreatorAttachmentPost,
  autoScheduleReadyCreatorRowById,
} from '../../services/creator/creatorRowScheduler';

const READY_CONTENT = {
  creator_lifecycle_state: 'ready_for_schedule',
  creator_lifecycle_history: [{ to: 'awaiting_media_upload' }, { to: 'media_uploaded' }, { to: 'ready_for_schedule' }],
  uploaded_media_url: 'https://cdn.test/clip.mp4',
  upload_validation: { valid: true },
  marketing_package: { caption: 'Launch teaser', hashtags: ['#launch', '#omnivyra'] },
};

const ROW = {
  id: 'plan-1',
  campaign_id: 'campaign-1',
  date: '2099-01-15',
  scheduled_time: '09:00',
  topic: 'Product launch',
  title: 'Launch',
  content_type: 'reel',
};

beforeEach(() => {
  jest.clearAllMocks();
  captured.inserts.length = 0;
  captured.updates.length = 0;
  resetDbState();
});

// ───────────────────────────────────────────────────────────────────────────
// BOLT-CAP-1 sink gate — scheduleCreatorAttachmentPost (the shared creator
// insert seam: uploaded/pending-upload videos and rendered autonomous rows)
// must never insert a pair the capability authority refuses.
// (Harness above copied verbatim from creatorPostUploadSchedule.test.ts.)
// ───────────────────────────────────────────────────────────────────────────
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';

const call = (over: Partial<Parameters<typeof scheduleCreatorAttachmentPost>[0]> & { content_type?: string }) => {
  const { content_type, ...rest } = over;
  return scheduleCreatorAttachmentPost({
    row: { ...ROW, ...(content_type ? { content_type } : {}) },
    attachedContent: { ...READY_CONTENT },
    userId: 'user-1',
    campaignId: 'campaign-1',
    platform: 'instagram',
    socialAccountId: 'acc-1',
    dbPlatform: 'instagram',
    dbContentType: 'reel',
    ...rest,
  });
};

describe('BOLT-CAP-1 — premises', () => {
  test('pairs used below', () => {
    expect(isValidPlatformFormatPair('reddit', 'video')).toBe(false);
    expect(isValidPlatformFormatPair('instagram', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('linkedin', 'video')).toBe(true);
    // Supported pairs stay supported under PR #484's D-E2-1 policy too.
    expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
  });
});

describe('BOLT-CAP-1 — scheduleCreatorAttachmentPost sink gate', () => {
  test('pending-upload video on an unsupported platform (reddit) is refused: no insert, no enqueue, no lifecycle flip', async () => {
    const result = await call({ content_type: 'video', platform: 'reddit', dbPlatform: 'reddit', dbContentType: 'video' });
    expect(result.status).toBe('skipped');
    expect(result.scheduledPostId).toBeNull();
    expect(result.reason).toMatch(/^capability_unsupported/);
    expect(captured.inserts.filter((i) => i.table === 'scheduled_posts')).toHaveLength(0);
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(captured.updates.filter((u) => u.table === 'daily_content_plans')).toHaveLength(0);
  });

  test('rendered carousel on instagram is refused (never rerouted)', async () => {
    const result = await call({ content_type: 'carousel', platform: 'instagram', dbContentType: 'feed_post' });
    expect(result.status).toBe('skipped');
    expect(captured.inserts.filter((i) => i.table === 'scheduled_posts')).toHaveLength(0);
  });

  test('pending-upload video on a supported platform schedules (control): linkedin video', async () => {
    const result = await call({ content_type: 'video', platform: 'linkedin', dbPlatform: 'linkedin', dbContentType: 'video' });
    expect(result.status).toBe('scheduled');
    const inserts = captured.inserts.filter((i) => i.table === 'scheduled_posts');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].payload).toMatchObject({ platform: 'linkedin', content_type: 'video' });
  });

  test('supported carousel on linkedin schedules (control)', async () => {
    const result = await call({ content_type: 'carousel', platform: 'linkedin', dbPlatform: 'linkedin', dbContentType: 'post' });
    expect(result.status).toBe('scheduled');
    const inserts = captured.inserts.filter((i) => i.table === 'scheduled_posts');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].payload).toMatchObject({ platform: 'linkedin' });
  });

  test("tenant isolation: tenant A's supported row does not let tenant B's unsupported row insert", async () => {
    const [a, b] = await Promise.all([
      call({ userId: 'user-A', campaignId: 'camp-A', content_type: 'video', platform: 'linkedin', dbPlatform: 'linkedin', dbContentType: 'video' }),
      call({ userId: 'user-B', campaignId: 'camp-B', content_type: 'video', platform: 'reddit', dbPlatform: 'reddit', dbContentType: 'video' }),
    ]);
    expect(a.status).toBe('scheduled');
    expect(b.status).toBe('skipped');
    const inserts = captured.inserts.filter((i) => i.table === 'scheduled_posts');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].payload).toMatchObject({ user_id: 'user-A', platform: 'linkedin' });
  });
});
