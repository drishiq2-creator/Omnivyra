/**
 * G pass (a) round 3 N1 (2026-12-09): the round-2 B-1 fix end to end with REAL code on the whole path:
 * publishToPlatform -> refreshPlatformToken -> refreshLinkedInToken -> getOAuthCredentialsForPlatform ->
 * platformOauthConfigService (the platform_oauth_configs read is the only DB fixture that fails).
 * An unreadable OAuth config while a LinkedIn token is expiring: nothing is parked, no refresh outcome (and so no
 * retry count) is written, nothing is sent, and the post fails as a retryable "temporarily unavailable".
 */
export {};

const mockMarkNeedsReauth = jest.fn();
const mockPublishLinkedIn = jest.fn();
const socialAccountWrites: Array<Record<string, unknown>> = [];
let configReadFails = true;

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }), { virtual: true });
jest.mock('axios', () => ({ post: jest.fn(async () => { throw new Error('no provider call expected'); }), get: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const b: any = { select: () => b, eq: () => b };
      b.maybeSingle = async () => (table === 'platform_oauth_configs' && configReadFails
        ? { data: null, error: { message: 'connection reset' } }
        : { data: null, error: null });
      return b;
    },
  },
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const b: any = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: null, error: null }) };
    b.update = (p: Record<string, unknown>) => { if (table === 'social_accounts') socialAccountWrites.push(p); return { eq: async () => ({ error: null }) }; };
    return b;
  },
}));
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  getToken: jest.fn(async () => ({ access_token: 'old', refresh_token: 'r', expires_at: new Date(Date.now() + 60_000).toISOString() })),
  isTokenExpiringSoon: () => true,
  setToken: jest.fn(),
  markSocialAccountNeedsReauth: (...a: unknown[]) => mockMarkNeedsReauth(...a),
}));
jest.mock('../../db/queries', () => ({
  getScheduledPost: jest.fn(async () => ({ id: 'sp-1', platform: 'linkedin', content: 'body', social_account_id: 'acct-1', status: 'scheduled' })),
  getSocialAccount: jest.fn(async () => ({ id: 'acct-1', platform: 'linkedin', is_active: true })),
}));
jest.mock('../../services/platformContentValidator', () => ({ validatePlatformContentCompatibility: () => ({ ok: true, capability: 'text' }) }));
jest.mock('../../adapters/linkedinAdapter', () => ({ publishToLinkedIn: (...a: unknown[]) => mockPublishLinkedIn(...a) }));
jest.mock('../../adapters/facebookAdapter', () => ({ publishToFacebook: jest.fn() }));
jest.mock('../../adapters/xAdapter', () => ({ publishToX: jest.fn() }));
jest.mock('../../adapters/instagramAdapter', () => ({ publishToInstagram: jest.fn() }));
jest.mock('../../adapters/youtubeAdapter', () => ({ publishToYouTube: jest.fn() }));
jest.mock('../../adapters/tiktokAdapter', () => ({ publishToTikTok: jest.fn() }));
jest.mock('../../adapters/spotifyAdapter', () => ({ publishToSpotify: jest.fn() }));

import { publishToPlatform } from '../../adapters/platformAdapter';

beforeEach(() => {
  jest.clearAllMocks();
  socialAccountWrites.length = 0;
  configReadFails = true;
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('real refresh + publish: an unreadable OAuth config', () => {
  it('CRITICAL: not parked, no refresh outcome written, nothing sent, retryable CREDENTIALS_TEMPORARILY_UNAVAILABLE', async () => {
    const r: any = await publishToPlatform('sp-1', 'acct-1');
    expect(r.error).toMatchObject({ code: 'CREDENTIALS_TEMPORARILY_UNAVAILABLE', retryable: true, delivery: 'not_sent' });
    expect(mockMarkNeedsReauth).not.toHaveBeenCalled();
    expect(socialAccountWrites).toEqual([]); // no refresh_status / refresh_retry_count write
    expect(mockPublishLinkedIn).not.toHaveBeenCalled();
  });
});
