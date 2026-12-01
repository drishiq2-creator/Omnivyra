/**
 * E2 (owner row T-6c, 2026-11-29): X ingestion keeps the reply-target fields it
 * already fetches.
 *
 * buildXConversationSearchUrl requests
 *   tweet.fields=created_at,author_id,conversation_id,in_reply_to_user_id
 * but normalizeTwitterComments kept only id / text / author_id / created_at, so
 * `in_reply_to_user_id` (whom a reply answers) was fetched, billed and thrown
 * away. A future X reply-eligibility check ("only when the author mentioned or
 * quoted the connected account") needs it, so it is now carried, with
 * conversation_id and author_id, as `raw_payload.x` on every row handed to the
 * unified engagement sync (engagement_messages.raw_payload).
 *
 * post_comments has NO raw_payload column, so the post_comments upsert must not
 * gain the field (asserted below).
 *
 * Control: a non-X platform (LinkedIn) through the same harness carries no
 * raw_payload, and an X row that lacks the field records null, never a guess.
 */

export {};

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));

const mockSyncUnified = jest.fn();
const mockGetToken = jest.fn();
const mockGetScheduledPost = jest.fn();
const mockAdapterFetch = jest.fn();
const upserts: Array<{ table: string; rows: any }> = [];

jest.mock('../../services/campaignAccessService', () => ({
  resolveCampaignCompanyId: async () => 'co-1',
}));
jest.mock('../../db/campaignVersionStore', () => ({ getLatestCampaignVersionByCampaignId: jest.fn() }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: (...a: any[]) => mockGetToken(...a),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: jest.fn() }));
jest.mock('../../db/queries', () => ({ getScheduledPost: (...a: any[]) => mockGetScheduledPost(...a) }));
jest.mock('../../services/platformAdapters', () => ({
  getPlatformAdapter: () => ({ fetchComments: (...a: any[]) => mockAdapterFetch(...a) }),
}));
jest.mock('../../services/platformRegistryService', () => ({ getPlatformCategory: () => 'social' }));
jest.mock('../../services/engagementNormalizationService', () => ({
  syncFromPostComments: (...a: any[]) => mockSyncUnified(...a),
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    if (table === 'social_accounts') {
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { company_id: 'co-1' }, error: null }) }) }) };
    }
    if (table === 'user_company_roles') {
      return { select: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [] }) }) }) }) };
    }
    return {
      upsert: (rows: any) => {
        upserts.push({ table, rows });
        const p: any = Promise.resolve({ data: [], error: null });
        p.select = async () => ({ data: [], error: null });
        return p;
      },
    };
  },
}));

let ingestComments: typeof import('../../services/engagementIngestionService').ingestComments;

beforeAll(async () => {
  ({ ingestComments } = await import('../../services/engagementIngestionService'));
});

const X_REPLIES = {
  data: [
    // A direct reply to our post (our account id is 'acct-x-uid').
    { id: 'r1', text: '@us thanks', author_id: 'u-111', conversation_id: 't1', in_reply_to_user_id: 'acct-x-uid', created_at: '2026-11-01T00:00:00Z' },
    // A reply to another participant inside the same conversation.
    { id: 'r2', text: 'agree with you', author_id: 'u-222', conversation_id: 't1', in_reply_to_user_id: 'u-111', created_at: '2026-11-01T00:01:00Z' },
    // The field is absent: it must be recorded as null, never inferred.
    { id: 'r3', text: 'no field here', author_id: 'u-333', created_at: '2026-11-01T00:02:00Z' },
  ],
};

function post(platform: string) {
  return {
    id: 'p1', platform, platform_post_id: 't1',
    social_account_id: 'acct-1', campaign_id: 'camp-1', user_id: 'user-1',
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  upserts.length = 0;
  mockGetToken.mockResolvedValue({ access_token: 'tok', refresh_token: 'r', is_active: true });
  mockSyncUnified.mockResolvedValue({ synced: 0, errors: 0 });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

function syncedRows(): any[] {
  expect(mockSyncUnified).toHaveBeenCalledTimes(1);
  return mockSyncUnified.mock.calls[0][0];
}

describe('E2 X reply-target fields reach the unified sync as raw_payload.x', () => {
  it('CRITICAL: in_reply_to_user_id, conversation_id and author_id are retained per reply', async () => {
    mockGetScheduledPost.mockResolvedValue(post('x'));
    mockAdapterFetch.mockResolvedValue(X_REPLIES);

    const r = await ingestComments('p1');
    expect(r.success).toBe(true);

    const byId = Object.fromEntries(syncedRows().map((row) => [row.platform_comment_id, row]));
    expect(byId.r1.raw_payload).toEqual({ x: { in_reply_to_user_id: 'acct-x-uid', conversation_id: 't1', author_id: 'u-111' } });
    expect(byId.r2.raw_payload).toEqual({ x: { in_reply_to_user_id: 'u-111', conversation_id: 't1', author_id: 'u-222' } });
  });

  it('a reply without the field records null, never a guessed target', async () => {
    mockGetScheduledPost.mockResolvedValue(post('twitter'));
    mockAdapterFetch.mockResolvedValue(X_REPLIES);

    await ingestComments('p1');

    const r3 = syncedRows().find((row) => row.platform_comment_id === 'r3');
    expect(r3.raw_payload).toEqual({ x: { in_reply_to_user_id: null, conversation_id: null, author_id: 'u-333' } });
  });

  it('post_comments (no raw_payload column) does not receive the field', async () => {
    mockGetScheduledPost.mockResolvedValue(post('x'));
    mockAdapterFetch.mockResolvedValue(X_REPLIES);

    await ingestComments('p1');

    const pc = upserts.filter((u) => u.table === 'post_comments');
    expect(pc.length).toBe(1);
    for (const row of pc[0].rows) expect(row).not.toHaveProperty('raw_payload');
  });

  it('control: a LinkedIn comment through the same harness carries no X payload', async () => {
    mockGetScheduledPost.mockResolvedValue(post('linkedin'));
    mockAdapterFetch.mockResolvedValue({ elements: [{ id: 'urn:li:comment:9', message: { text: 'hi' }, actor: { name: 'A' } }] });

    await ingestComments('p1');

    const rows = syncedRows();
    expect(rows.length).toBe(1);
    expect(rows[0].raw_payload ?? null).toBeNull();
  });
});
