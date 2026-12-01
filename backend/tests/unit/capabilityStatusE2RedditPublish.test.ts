/**
 * E2 (owner row T-6, 2026-11-29): a Reddit publish is refused NON-RETRYABLY
 * before dispatch.
 *
 * THE DEFECT
 * ----------
 * The content registry claimed Reddit could publish text / writer / image, but
 * backend/adapters/platformAdapter.ts has no Reddit case, so the dispatcher
 * threw `Unsupported platform: reddit` into its catch-all, which answers
 * `PUBLISH_ERROR` with `retryable: true`. Every Reddit row was accepted, failed
 * and was retried.
 *
 * THE FIX (registry only; the adapter is not edited)
 * --------------------------------------------------
 * Reddit keeps its provider capability as a DISABLED declaration, and its
 * executable list is empty, so the capability validator at Step 1.5 of
 * publishToPlatform refuses it with `retryable: false`, `delivery: 'not_sent'`
 * before any account, token or adapter is touched.
 *
 * The real platformContentValidator and the real registry are used. Control: a
 * LinkedIn row through the same harness reaches its adapter.
 */

export {};

const mockGetScheduledPost = jest.fn();
const mockGetSocialAccount = jest.fn();
const mockGetToken = jest.fn();
const mockPublishLinkedIn = jest.fn();

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: (...a: any[]) => mockGetToken(...a),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/tokenRefresh', () => ({
  refreshPlatformToken: jest.fn(),
  refreshTwitterTokenIfNeeded: jest.fn(),
}));
jest.mock('../../db/queries', () => ({
  getScheduledPost: (...a: any[]) => mockGetScheduledPost(...a),
  getSocialAccount: (...a: any[]) => mockGetSocialAccount(...a),
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../adapters/linkedinAdapter', () => ({ publishToLinkedIn: (...a: any[]) => mockPublishLinkedIn(...a) }));
jest.mock('../../adapters/facebookAdapter', () => ({ publishToFacebook: jest.fn() }));
jest.mock('../../adapters/xAdapter', () => ({ publishToX: jest.fn() }));
jest.mock('../../adapters/instagramAdapter', () => ({ publishToInstagram: jest.fn() }));
jest.mock('../../adapters/youtubeAdapter', () => ({ publishToYouTube: jest.fn() }));
jest.mock('../../adapters/tiktokAdapter', () => ({ publishToTikTok: jest.fn() }));
jest.mock('../../adapters/spotifyAdapter', () => ({ publishToSpotify: jest.fn() }));
jest.mock('../../adapters/pinterestAdapter', () => ({ publishToPinterest: jest.fn() }));

let publishToPlatform: typeof import('../../adapters/platformAdapter').publishToPlatform;

beforeAll(async () => {
  ({ publishToPlatform } = await import('../../adapters/platformAdapter'));
});

function row(platform: string, content_type: string) {
  return { id: 'sp-1', platform, content_type, content: 'a text post', media_urls: [], social_account_id: 'acct-1', status: 'scheduled' };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockGetToken.mockResolvedValue({ access_token: 'tok', refresh_token: 'r', expires_at: '2999-01-01T00:00:00Z' });
  mockPublishLinkedIn.mockResolvedValue({ success: true, platform_post_id: 'urn:li:share:1' });
});
afterEach(() => jest.restoreAllMocks());

describe('E2 Reddit publish is refused before dispatch, non-retryably', () => {
  it.each(['post', 'article', 'image'])('reddit %s -> CAPABILITY_NOT_SUPPORTED, retryable:false, not_sent', async (contentType) => {
    mockGetScheduledPost.mockResolvedValue(row('reddit', contentType));
    mockGetSocialAccount.mockResolvedValue({ id: 'acct-1', platform: 'reddit', is_active: true });

    const r = await publishToPlatform('sp-1', 'acct-1');

    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('CAPABILITY_NOT_SUPPORTED');
    expect(r.error?.retryable).toBe(false);
    expect((r.error as any)?.delivery).toBe('not_sent');
    expect(r.error?.message).toMatch(/Reddit publishing is not implemented/);
    // Refused at Step 1.5: no account read, no token read.
    expect(mockGetSocialAccount).not.toHaveBeenCalled();
    expect(mockGetToken).not.toHaveBeenCalled();
  });

  it('control: a LinkedIn text post through the same harness reaches its adapter', async () => {
    mockGetScheduledPost.mockResolvedValue(row('linkedin', 'post'));
    mockGetSocialAccount.mockResolvedValue({ id: 'acct-1', platform: 'linkedin', is_active: true });

    const r = await publishToPlatform('sp-1', 'acct-1');

    expect(mockPublishLinkedIn).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(true);
  });
});
