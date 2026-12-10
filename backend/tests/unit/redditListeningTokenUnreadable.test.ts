/**
 * G pass (a) round 4 NB-g (2026-12-09): platformTokenService.getToken now THROWS when the token cannot be READ (round
 * 4 BL-1; it used to answer null). The Reddit listening connector must treat a KNOWN transient token-path error as
 * "temporarily unavailable" (retryable), never a crash: the keyword stream checks every sub-connector in one loop, so a
 * throw there would stop the whole stream. Mocked token service and fetch; no network.
 */
let tokenBehaviour: 'unreadable' | 'bug' | 'none' = 'unreadable';
jest.mock('../../services/platformTokenService', () => ({
  getToken: jest.fn(async () => {
    if (tokenBehaviour === 'unreadable') throw Object.assign(new Error('read failed'), { name: 'TokenStoreReadError' });
    if (tokenBehaviour === 'bug') throw new TypeError('cannot read x of undefined');
    return null;
  }),
}));

import { redditListeningConnector } from '../../services/connectors/redditListeningConnector';

const org = { organizationId: 'org-1' };
beforeEach(() => {
  tokenBehaviour = 'unreadable';
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (global as any).fetch = jest.fn(async () => { throw new Error('no network expected'); });
});
afterEach(() => jest.restoreAllMocks());

describe('Reddit listening: an unreadable token is temporarily unavailable, never a crash', () => {
  it('eligibility / scopes / rate limits answer "temporarily unreadable" (not "scope missing"), nothing thrown, no network', async () => {
    await expect(redditListeningConnector.validateEligibility({ ...org, sourceIdentifier: 'marketing' } as any))
      .resolves.toMatchObject({ eligible: false, reasons: ['oauth_token_temporarily_unreadable'] });
    await expect(redditListeningConnector.validateScopes(org as any)).resolves.toMatchObject({ sufficient: false, missing: ['oauth_token_temporarily_unreadable'] });
    await expect(redditListeningConnector.validateRateLimits(org as any)).resolves.toMatchObject({ available: false, detail: 'oauth_token_temporarily_unreadable' });
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
  it('fetchSignals fails with the retryable reason (the execution is retried next run), no network', async () => {
    await expect(redditListeningConnector.fetchSignals({ ...org, sourceIdentifier: 'marketing', keywords: ['crm'], maxPosts: 5, maxComments: 0, maxPages: 1, timeoutMs: 5000 } as any))
      .rejects.toThrow('oauth_token_temporarily_unreadable');
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
  it('CONTROL: no token at all is still "oauth_token_unavailable" / scope missing', async () => {
    tokenBehaviour = 'none';
    await expect(redditListeningConnector.validateEligibility({ ...org, sourceIdentifier: 'marketing' } as any))
      .resolves.toMatchObject({ reasons: ['oauth_token_unavailable'] });
  });
  it('CONTROL: an UNKNOWN error (a bug) still throws (it is not hidden as "unavailable")', async () => {
    tokenBehaviour = 'bug';
    await expect(redditListeningConnector.validateScopes(org as any)).rejects.toBeInstanceOf(TypeError);
  });
});
