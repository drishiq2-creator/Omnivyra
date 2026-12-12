/**
 * WP F1 (SH-9 / LI-7): a failed or empty provider analytics read is NOT a measurement.
 *
 * Before: every ingester in platformAnalyticsIngester wrapped its fetch in `catch { return {}; }`, and
 * runPendingPostPolls turned `{}` into an all-zero post_analytics row and closed the poll (markPollDone).
 * A successful read that did not contain the post (YouTube `items: []`, TikTok video absent) also produced zeros.
 *
 * After: the ingester throws; the job takes its existing failure path (markPollFailed, status 'failed' after 3
 * attempts). No zero row, no markPollDone.
 *
 * The ingester module is REAL here (only global.fetch is faked, per URL). TPIG mode is unset (gate returns early).
 */

type Poll = {
  id: string; scheduled_post_id: string; social_account_id: string; platform: string;
  platform_post_id: string; company_id: string; user_id: string; attempts: number;
};
const mockState: {
  polls: Poll[];
  accounts: Array<Record<string, unknown>>;
  updates: Array<{ table: string; patch: Record<string, unknown>; col: string; val: unknown }>;
} = { polls: [], accounts: [], updates: [] };

jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const rows = table === 'post_analytics_polls' ? mockState.polls
        : table === 'social_accounts' ? mockState.accounts : [];
      const b: any = {};
      for (const m of ['select', 'eq', 'lte', 'order', 'limit', 'in']) b[m] = () => b;
      b.then = (res: any, rej: any) => Promise.resolve({ data: rows, error: null }).then(res, rej);
      return b;
    },
    rpc: jest.fn(),
  },
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => ({
    update: (patch: Record<string, unknown>) => ({
      eq: async (col: string, val: unknown) => { mockState.updates.push({ table, patch, col, val }); return { error: null }; },
    }),
  }),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../auth/tokenStore', () => ({
  getToken: jest.fn(),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../db/platformMetricsSnapshotStore', () => ({ getLatestSnapshotsPerPlatform: jest.fn() }));
jest.mock('../../services/analyticsNormalizationService', () => {
  const actual = jest.requireActual('../../services/analyticsNormalizationService');
  return {
    ...actual,
    upsertPostAnalytics: jest.fn(),
    upsertGrowthSnapshot: jest.fn(),
    markPollDone: jest.fn(),
    markPollFailed: jest.fn(),
  };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const tokenStore = require('../../auth/tokenStore');
const snapshots = require('../../db/platformMetricsSnapshotStore');
const norm = require('../../services/analyticsNormalizationService');
const normActual = jest.requireActual('../../services/analyticsNormalizationService');
const { ingestLinkedInPost, ingestYouTubePost, ingestTikTokPost } = require('../../services/platformAnalyticsIngester');
const { runPendingPostPolls, runDailyGrowthIngestion } = require('../../jobs/analyticsIngestionJob');
/* eslint-enable @typescript-eslint/no-var-requires */

type Route = { match: string; status: number; body: unknown };
let routes: Route[] = [];
const fetchCalls: Array<{ url: string; auth: string | undefined }> = [];
const fakeFetch = jest.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
  fetchCalls.push({ url, auth: init?.headers?.Authorization });
  const r = routes.find((x) => url.includes(x.match));
  if (!r) throw new Error(`unrouted fetch ${url}`);
  const text = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
  return { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => text, headers: { get: () => null } };
});

let warn: jest.SpyInstance;
const CO_A = 'company-A';
const CO_B = 'company-B';
const poll = (over: Partial<Poll>): Poll => ({
  id: 'poll-A', scheduled_post_id: 'sp-A', social_account_id: 'acct-A', platform: 'linkedin',
  platform_post_id: 'urn:li:share:A1', company_id: CO_A, user_id: 'user-A', attempts: 0, ...over,
});

beforeAll(() => { (global as any).fetch = fakeFetch; });
beforeEach(() => {
  delete process.env.TPIG_ENFORCEMENT_MODE;
  mockState.polls = []; mockState.accounts = []; mockState.updates = [];
  routes = []; fetchCalls.length = 0;
  tokenStore.getToken.mockImplementation(async (id: string) => ({ access_token: `tok-${id}` }));
  snapshots.getLatestSnapshotsPerPlatform.mockImplementation(async () => []);
  norm.upsertPostAnalytics.mockImplementation(async () => undefined);
  norm.upsertGrowthSnapshot.mockImplementation(async () => undefined);
  norm.markPollDone.mockImplementation(normActual.markPollDone);
  norm.markPollFailed.mockImplementation(normActual.markPollFailed);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

const pollWrites = () => mockState.updates.filter((u) => u.table === 'post_analytics_polls');

describe('F1 post polls: a failed read is a failed attempt, never a zero row', () => {
  it('scenario exists: the poll is selected and the provider is actually called', async () => {
    mockState.polls = [poll({})];
    routes = [{ match: 'socialActions', status: 403, body: { message: 'forbidden' } }];
    await runPendingPostPolls();
    expect(fetchCalls.map((c) => c.url)).toEqual([expect.stringContaining('api.linkedin.com/v2/socialActions/')]);
  });

  it('1. LinkedIn 403: no upsert, markPollFailed(poll-A, 1), markPollDone never called', async () => {
    mockState.polls = [poll({})];
    routes = [{ match: 'socialActions', status: 403, body: { message: 'forbidden' } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(norm.markPollDone).not.toHaveBeenCalled();
    expect(norm.markPollFailed).toHaveBeenCalledWith('poll-A', 1);
    expect(pollWrites()).toEqual([
      { table: 'post_analytics_polls', patch: expect.objectContaining({ status: 'pending', attempts: 1 }), col: 'id', val: 'poll-A' },
    ]);
  });

  it('2. control: LinkedIn 200 with a real count is stored and the poll closes', async () => {
    mockState.polls = [poll({})];
    routes = [{ match: 'socialActions', status: 200, body: { likesSummary: { totalLikes: 7 } } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).toHaveBeenCalledTimes(1);
    expect(norm.upsertPostAnalytics.mock.calls[0][0].metrics.likes).toBe(7);
    expect(norm.markPollDone).toHaveBeenCalledWith('poll-A');
    expect(norm.markPollFailed).not.toHaveBeenCalled();
  });

  it('LinkedIn 200 with an EMPTY body is "not returned": failed attempt, no zero row', async () => {
    mockState.polls = [poll({})];
    routes = [{ match: 'socialActions', status: 200, body: undefined }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(norm.markPollDone).not.toHaveBeenCalled();
    expect(norm.markPollFailed).toHaveBeenCalledWith('poll-A', 1);
  });

  it('4. YouTube 200 {items:[]} (deleted/private video): no upsert, markPollFailed', async () => {
    mockState.polls = [poll({ platform: 'youtube', platform_post_id: 'vid-A' })];
    routes = [{ match: 'youtube/v3/videos', status: 200, body: { items: [] } }];
    await runPendingPostPolls();
    expect(fetchCalls).toHaveLength(1);
    expect(norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(norm.markPollDone).not.toHaveBeenCalled();
    expect(norm.markPollFailed).toHaveBeenCalledWith('poll-A', 1);
  });

  it('YouTube control: a returned video is stored', async () => {
    mockState.polls = [poll({ platform: 'youtube', platform_post_id: 'vid-A' })];
    routes = [{ match: 'youtube/v3/videos', status: 200, body: { items: [{ id: 'vid-A', statistics: { viewCount: '12', likeCount: '3', commentCount: '1' } }] } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics.mock.calls[0][0].metrics).toMatchObject({ views: 12, likes: 3, comments: 1 });
    expect(norm.markPollDone).toHaveBeenCalledWith('poll-A');
  });

  it('TikTok 200 without the video: no upsert, markPollFailed; control with the video is stored', async () => {
    mockState.polls = [poll({ platform: 'tiktok', platform_post_id: 'tt-A' })];
    routes = [{ match: 'open.tiktokapis.com/v2/video/list', status: 200, body: { data: { videos: [{ id: 'other', like_count: 99 }] } } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(norm.markPollFailed).toHaveBeenCalledWith('poll-A', 1);

    jest.clearAllMocks();
    norm.markPollDone.mockImplementation(normActual.markPollDone);
    norm.markPollFailed.mockImplementation(normActual.markPollFailed);
    routes = [{ match: 'open.tiktokapis.com/v2/video/list', status: 200, body: { data: { videos: [{ id: 'tt-A', like_count: 5 }] } } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics.mock.calls[0][0].metrics.likes).toBe(5);
    expect(norm.markPollDone).toHaveBeenCalledWith('poll-A');
  });

  it('5. third failed attempt: real markPollFailed writes status failed/attempts 3; no upsert, no done', async () => {
    mockState.polls = [poll({ attempts: 2 })];
    routes = [{ match: 'socialActions', status: 500, body: { message: 'boom' } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(norm.markPollDone).not.toHaveBeenCalled();
    expect(pollWrites()).toEqual([
      { table: 'post_analytics_polls', patch: expect.objectContaining({ status: 'failed', attempts: 3 }), col: 'id', val: 'poll-A' },
    ]);
  });

  it('6. tenant: company A fails, company B succeeds; only B is written, only A is marked failed, tokens not crossed', async () => {
    mockState.polls = [
      poll({}),
      poll({ id: 'poll-B', scheduled_post_id: 'sp-B', social_account_id: 'acct-B', platform_post_id: 'urn:li:share:B1', company_id: CO_B, user_id: 'user-B' }),
    ];
    routes = [
      { match: encodeURIComponent('urn:li:share:A1'), status: 403, body: { message: 'forbidden' } },
      { match: encodeURIComponent('urn:li:share:B1'), status: 200, body: { likesSummary: { totalLikes: 4 } } },
    ];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).toHaveBeenCalledTimes(1);
    const row = norm.upsertPostAnalytics.mock.calls[0][0];
    expect(row).toMatchObject({ scheduled_post_id: 'sp-B', user_id: 'user-B' });
    expect(row.metrics).toMatchObject({ platform_post_id: 'urn:li:share:B1', likes: 4 });
    expect(JSON.stringify(norm.upsertPostAnalytics.mock.calls)).not.toContain('A1');
    expect(norm.markPollFailed.mock.calls).toEqual([['poll-A', 1]]);
    expect(norm.markPollDone.mock.calls).toEqual([['poll-B']]);
    expect(fetchCalls.find((c) => c.url.includes(encodeURIComponent('urn:li:share:B1')))?.auth).toBe('Bearer tok-acct-B');
    expect(fetchCalls.find((c) => c.url.includes(encodeURIComponent('urn:li:share:A1')))?.auth).toBe('Bearer tok-acct-A');
  });
});

describe('F1 ingester contract: a failed read rejects instead of resolving {}', () => {
  it('3. ingestLinkedInPost with HTTP 500 rejects', async () => {
    routes = [{ match: 'socialActions', status: 500, body: { message: 'upstream' } }];
    await expect(ingestLinkedInPost('urn:li:share:A1', 'tok-A')).rejects.toThrow();
  });
  it('3 control: ingestLinkedInPost with HTTP 200 resolves the counts', async () => {
    routes = [{ match: 'socialActions', status: 200, body: { likesSummary: { totalLikes: 2 } } }];
    await expect(ingestLinkedInPost('urn:li:share:A1', 'tok-A')).resolves.toMatchObject({ likes: 2 });
  });
  it('ingestYouTubePost with items:[] rejects; ingestTikTokPost without the video rejects', async () => {
    routes = [
      { match: 'youtube/v3/videos', status: 200, body: { items: [] } },
      { match: 'open.tiktokapis.com', status: 200, body: { data: { videos: [] } } },
    ];
    await expect(ingestYouTubePost('vid-A', 'tok-A')).rejects.toThrow(/not returned/);
    await expect(ingestTikTokPost('tt-A', 'tok-A')).rejects.toThrow(/not returned/);
  });
});

describe('F1 growth: a failed read writes no snapshot and is logged', () => {
  const acct = { id: 'acct-X', company_id: CO_A, platform: 'twitter', platform_user_id: 'xu-1', user_id: 'user-A' };
  it('7. X growth 401: upsertGrowthSnapshot not called; the warning names the account', async () => {
    mockState.accounts = [acct];
    routes = [{ match: 'api.twitter.com/2/users/', status: 401, body: { detail: 'Unauthorized' } }];
    await runDailyGrowthIngestion();
    expect(fetchCalls).toHaveLength(1);
    expect(norm.upsertGrowthSnapshot).not.toHaveBeenCalled();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('growth failed for account acct-X'))).toBe(true);
  });
  it('7 control: X growth 200 writes the snapshot', async () => {
    mockState.accounts = [acct];
    routes = [{ match: 'api.twitter.com/2/users/', status: 200, body: { data: { public_metrics: { followers_count: 11 } } } }];
    await runDailyGrowthIngestion();
    expect(norm.upsertGrowthSnapshot).toHaveBeenCalledTimes(1);
    expect(norm.upsertGrowthSnapshot.mock.calls[0][0]).toMatchObject({ company_id: CO_A, social_account_id: 'acct-X' });
    expect(norm.upsertGrowthSnapshot.mock.calls[0][0].growth.followers).toBe(11);
  });
  it('YouTube growth with items:[] (channel not returned) writes no NaN snapshot', async () => {
    mockState.accounts = [{ ...acct, id: 'acct-Y', platform: 'youtube', platform_user_id: 'ch-1' }];
    routes = [{ match: 'youtube/v3/channels', status: 200, body: { items: [] } }];
    await runDailyGrowthIngestion();
    expect(fetchCalls).toHaveLength(1);
    expect(norm.upsertGrowthSnapshot).not.toHaveBeenCalled();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('growth failed for account acct-Y'))).toBe(true);
  });
});

describe('F1 job guard: an ingester that resolves an empty object is treated as a failure', () => {
  const loadJobWithIngesterResult = (result: unknown) => {
    let job: any;
    jest.isolateModules(() => {
      jest.doMock('../../services/platformAnalyticsIngester', () => {
        const f = async () => result;
        return new Proxy({}, { get: () => f });
      });
      // The isolated registry re-runs every mock factory: wire THESE instances, or getToken would return
      // undefined and the poll would fail on the token path (passing for the wrong reason).
      const ts = require('../../auth/tokenStore');
      ts.getToken.mockImplementation(async (id: string) => ({ access_token: `tok-${id}` }));
      const n = require('../../services/analyticsNormalizationService');
      n.upsertPostAnalytics.mockImplementation(async () => undefined);
      n.markPollDone.mockImplementation(async () => undefined);
      n.markPollFailed.mockImplementation(async () => undefined);
      job = require('../../jobs/analyticsIngestionJob');
      job.__norm = n;
      job.__ts = ts;
    });
    return job;
  };
  it('an ingester resolving {} never yields a zero row and never closes the poll (defence in depth)', async () => {
    mockState.polls = [poll({})];
    const job = loadJobWithIngesterResult({});
    await job.runPendingPostPolls();
    expect(job.__ts.getToken).toHaveBeenCalledWith('acct-A'); // reached the provider read, not the token path
    expect(job.__norm.upsertPostAnalytics).not.toHaveBeenCalled();
    expect(job.__norm.markPollDone).not.toHaveBeenCalled();
    expect(job.__norm.markPollFailed).toHaveBeenCalledWith('poll-A', 1);
  });
  it('control: the same isolated harness with a non-empty result writes the row', async () => {
    mockState.polls = [poll({})];
    const job = loadJobWithIngesterResult({ likes: 1 });
    await job.runPendingPostPolls();
    expect(job.__norm.upsertPostAnalytics).toHaveBeenCalledTimes(1);
    expect(job.__norm.markPollDone).toHaveBeenCalledWith('poll-A');
  });
});

describe('F1 round 2: a valid 2xx with NONE of the requested metrics is "not returned", never zeros', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ing = require('../../services/platformAnalyticsIngester');
  it('LinkedIn post {} rejects; control: one metric present resolves', async () => {
    routes = [{ match: 'socialActions', status: 200, body: {} }];
    await expect(ing.ingestLinkedInPost('urn:li:share:A1', 'tok-A')).rejects.toThrow(/not returned/);
    routes = [{ match: 'socialActions', status: 200, body: { commentsSummary: { totalFirstLevelComments: 3 } } }];
    await expect(ing.ingestLinkedInPost('urn:li:share:A1', 'tok-A')).resolves.toMatchObject({ comments: 3, likes: 0 });
  });
  it.each([
    // 3E matrix 12-12: Instagram moved to the FB-Login host with valid metric names (was graph.instagram.com +
    // likes_count, which encoded the bug); instagramMetricsGraphFacebook.test.ts pins the new call
    ['instagram', 'ingestInstagramPost', 'graph.facebook.com/v22.0/post-1/insights', 'likes', 'likes'],
    ['facebook', 'ingestFacebookPost', 'graph.facebook.com', 'post_reach', 'reach'],
    ['threads', 'ingestThreadsPost', 'graph.threads.net', 'likes', 'likes'],
  ])('%s insights {data:[]} rejects; control: one metric present resolves', async (_p, fn, host, metric, field) => {
    routes = [{ match: host, status: 200, body: { data: [] } }];
    await expect(ing[fn]('post-1', 'tok-A')).rejects.toThrow(/not returned/);
    routes = [{ match: host, status: 200, body: { data: [{ name: metric, values: [{ value: 4 }] }] } }];
    await expect(ing[fn]('post-1', 'tok-A')).resolves.toMatchObject({ [field]: 4 });
  });
  it('TikTok growth with no user rejects; control: follower_count present resolves', async () => {
    routes = [{ match: 'open.tiktokapis.com/v2/user/info', status: 200, body: { data: {} } }];
    await expect(ing.ingestTikTokGrowth('tok-A', 9)).rejects.toThrow(/not returned/);
    routes = [{ match: 'open.tiktokapis.com/v2/user/info', status: 200, body: { data: { user: { follower_count: 12 } } } }];
    await expect(ing.ingestTikTokGrowth('tok-A', 9)).resolves.toMatchObject({ followers: 12, follower_gain: 3 });
  });

  describe('growth never writes follower_gain = 0 - previous', () => {
    const acct = { id: 'acct-L', company_id: CO_A, platform: 'linkedin', platform_user_id: 'li-1', user_id: 'user-A' };
    beforeEach(() => {
      snapshots.getLatestSnapshotsPerPlatform.mockImplementation(async (co: string) => (co === CO_A ? [{ platform: 'linkedin', followers: 50 }] : []));
    });
    it('LinkedIn growth {} with a previous snapshot of 50: no snapshot written (was followers 0, gain -50)', async () => {
      mockState.accounts = [acct];
      routes = [{ match: 'networkSizes', status: 200, body: {} }];
      await runDailyGrowthIngestion();
      expect(fetchCalls).toHaveLength(1);
      expect(norm.upsertGrowthSnapshot).not.toHaveBeenCalled();
      expect(warn.mock.calls.some((c) => String(c[0]).includes('growth failed for account acct-L'))).toBe(true);
    });
    it('control: LinkedIn growth 60 vs previous 50 writes gain 10', async () => {
      mockState.accounts = [acct];
      routes = [{ match: 'networkSizes', status: 200, body: { firstDegreeSize: 60 } }];
      await runDailyGrowthIngestion();
      expect(norm.upsertGrowthSnapshot.mock.calls[0][0].growth).toMatchObject({ followers: 60, follower_gain: 10 });
    });
    it('YouTube growth with a hidden subscriber count: no NaN / negative snapshot', async () => {
      mockState.accounts = [{ ...acct, id: 'acct-Y2', platform: 'youtube', platform_user_id: 'ch-2' }];
      routes = [{ match: 'youtube/v3/channels', status: 200, body: { items: [{ id: 'ch-2', statistics: { hiddenSubscriberCount: true, viewCount: '5' } }] } }];
      await runDailyGrowthIngestion();
      expect(norm.upsertGrowthSnapshot).not.toHaveBeenCalled();
    });
  });

  it('tenant: company A Instagram {data:[]} and company B Instagram with metrics -> only B written, only A failed', async () => {
    mockState.polls = [
      poll({ platform: 'instagram', platform_post_id: 'ig-post-A' }),
      poll({ id: 'poll-B', scheduled_post_id: 'sp-B', social_account_id: 'acct-B', platform: 'instagram', platform_post_id: 'ig-post-B', company_id: CO_B, user_id: 'user-B' }),
    ];
    routes = [
      { match: 'ig-post-A', status: 200, body: { data: [] } },
      { match: 'ig-post-B', status: 200, body: { data: [{ name: 'reach', values: [{ value: 8 }] }] } },
    ];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).toHaveBeenCalledTimes(1);
    expect(norm.upsertPostAnalytics.mock.calls[0][0]).toMatchObject({ scheduled_post_id: 'sp-B', user_id: 'user-B' });
    expect(norm.upsertPostAnalytics.mock.calls[0][0].metrics).toMatchObject({ platform_post_id: 'ig-post-B', reach: 8 });
    expect(norm.markPollFailed.mock.calls).toEqual([['poll-A', 1]]);
    expect(norm.markPollDone.mock.calls).toEqual([['poll-B']]);
  });
});

describe('G F3 (26c4e0d7b): a metric the provider did NOT return is stored as null (not measured), never an invented 0', () => {
  // content_analytics.impressions / views are integer, nullable, DEFAULT 0 in PROD: the job must pass an EXPLICIT null,
  // or the column default (and the old `?? 0`) turns "not measured" into a stored 0.
  it('Instagram (no impressions metric any more): impressions null, views = the plays value', async () => {
    mockState.polls = [poll({ platform: 'instagram', platform_post_id: 'ig-media-9' })];
    routes = [{ match: 'graph.facebook.com/v22.0/ig-media-9/insights', status: 200, body: { data: [
      { name: 'likes', values: [{ value: 3 }] }, { name: 'views', values: [{ value: 55 }] },
    ] } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics).toHaveBeenCalledTimes(1);
    const m = norm.upsertPostAnalytics.mock.calls[0][0].metrics;
    expect(m).toMatchObject({ likes: 3, views: 55 });
    expect(m.impressions).toBeNull();
  });
  it('LinkedIn (returns neither views nor impressions): both null, likes kept', async () => {
    mockState.polls = [poll({})];
    routes = [{ match: 'socialActions', status: 200, body: { likesSummary: { totalLikes: 7 } } }];
    await runPendingPostPolls();
    const m = norm.upsertPostAnalytics.mock.calls[0][0].metrics;
    expect(m.likes).toBe(7);
    expect(m.views).toBeNull();
    expect(m.impressions).toBeNull();
  });
  it('CONTROL: a provider that DOES return impressions keeps the real number (Facebook post_impressions)', async () => {
    mockState.polls = [poll({ platform: 'facebook', platform_post_id: 'fb-post-1' })];
    routes = [{ match: 'graph.facebook.com/v22.0/fb-post-1/insights', status: 200, body: { data: [
      { name: 'post_impressions', values: [{ value: 40 }] }, { name: 'post_reach', values: [{ value: 30 }] },
    ] } }];
    await runPendingPostPolls();
    expect(norm.upsertPostAnalytics.mock.calls[0][0].metrics).toMatchObject({ impressions: 40, reach: 30 });
  });
});
