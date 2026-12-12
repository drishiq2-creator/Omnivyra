/**
 * TPIG Phase B, WS-C - category 10 (background USE of connected accounts), BEHAVIOURAL:
 *   analytics ingestion (runDailyGrowthIngestion, runPendingPostPolls), engagement polling
 *   (processEngagementPollingJob -> ingestComments), WhatsApp broadcast (processBatch).
 * (The publish worker has its own suite: tpigGatePublishWorker.test.ts.)
 *
 * In 'enforce' a closed decision stops USE (no token read, no provider call) and the skip is recorded; nothing is
 * deleted. With the mode unset the worker behaves as today and the TPIG ledger is never read.
 */
import { ORG, approvedCatalogue, ledgerAccepting, setTpigMode } from '../helpers/tpigGateHarness';

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/tpigGateHarness').__db.from(t), rpc: jest.fn() } }));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => require('../helpers/tpigGateHarness').__db.from(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../auth/tokenStore', () => ({
  getToken: jest.fn(async () => ({ access_token: 'at', is_active: true })),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../services/platformAnalyticsIngester', () => {
  const growth = jest.fn(async () => ({ followers: 10 }));
  const post = jest.fn(async () => ({ likes: 1 }));
  return {
    ingestLinkedInPost: post, ingestLinkedInGrowth: growth, ingestInstagramPost: post, ingestInstagramGrowth: growth,
    ingestTwitterPost: post, ingestTwitterGrowth: growth, ingestYouTubePost: post, ingestYouTubeGrowth: growth,
    ingestTikTokPost: post, ingestTikTokGrowth: growth, ingestThreadsPost: post, ingestThreadsGrowth: growth,
    ingestPinterestPost: post, ingestPinterestGrowth: growth, ingestFacebookPost: post, ingestFacebookGrowth: growth,
  };
});
jest.mock('../../services/analyticsNormalizationService', () => ({
  upsertPostAnalytics: jest.fn(async () => undefined), upsertGrowthSnapshot: jest.fn(async () => undefined),
  markPollDone: jest.fn(async () => undefined), markPollFailed: jest.fn(async () => undefined),
}));
jest.mock('../../db/platformMetricsSnapshotStore', () => ({ getLatestSnapshotsPerPlatform: jest.fn(async () => []) }));
jest.mock('../../db/queries', () => ({ getScheduledPost: jest.fn() }));
jest.mock('../../services/creator/publishingOrganizationResolver', () => ({
  resolvePublishingOrganization: jest.fn(async () => '11111111-1111-4111-8111-111111111111'),
}));
jest.mock('../../services/jobRunner', () => ({
  runJob: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({ status: 'completed', result: await fn() })),
}));
jest.mock('../../services/whatsappAvailability', () => ({ assertWhatsAppEnabled: jest.fn(), isWhatsAppEnabled: () => true }));
jest.mock('../../auth/metaAuthService', () => ({ getValidAccessToken: jest.fn(async () => 'wa-token') }));
jest.mock('../../services/prospectIdentity/contactGovernanceRepository', () => ({
  loadTenantGovernanceRecords: jest.fn(async () => ({ ok: true, records: [] })),
}));
jest.mock('../../services/tpig/integrationAgreementLedger', () => ({
  ...jest.requireActual('../../services/tpig/integrationAgreementLedger'),
  readTpigRows: jest.fn(),
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const db = require('../helpers/tpigGateHarness').__db;
const ledger = require('../../services/tpig/integrationAgreementLedger');
const catalogue = require('../../services/tpig/agreementCatalogue');
const gov = require('../../services/tpig/governanceService');
const tokenStore = require('../../auth/tokenStore');
const ingester = require('../../services/platformAnalyticsIngester');
const norm = require('../../services/analyticsNormalizationService');
const queries = require('../../db/queries');
const metaAuth = require('../../auth/metaAuthService');
const orgResolver = require('../../services/creator/publishingOrganizationResolver');
const { runDailyGrowthIngestion, runPendingPostPolls } = require('../../jobs/analyticsIngestionJob');
const { processEngagementPollingJob } = require('../../queue/jobProcessors/engagementPollingProcessor');
const { processBatch } = require('../../services/whatsappBroadcastService');
/* eslint-enable @typescript-eslint/no-var-requires */

const CAT = approvedCatalogue();
const fetchMock = jest.fn(async () => { throw new Error('provider contacted'); });
let assertSpy: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeAll(() => { (global as any).fetch = fetchMock; });
afterAll(() => setTpigMode(undefined));
beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  setTpigMode(undefined);
  db.reset();
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
});
const enforceNone = () => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [])); };
const enforceAll = () => { setTpigMode('enforce'); ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all')); };
const warned = (needle: string) => warn.mock.calls.some((c) => String(c[0]).includes(needle));

describe('analytics ingestion: daily growth (runDailyGrowthIngestion)', () => {
  beforeEach(() => db.set('social_accounts', { id: 'acc-1', company_id: ORG, platform: 'twitter', platform_user_id: 'u1', user_id: 'x' }));

  it('mode unset: uses the account as today; TPIG ledger never read', async () => {
    await runDailyGrowthIngestion();
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-1');
    expect(norm.upsertGrowthSnapshot).toHaveBeenCalled();
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'social:x' }); // twitter -> social:x
  });
  it('enforce, no acceptance: account skipped with the reason recorded; no token read, nothing written', async () => {
    enforceNone();
    await runDailyGrowthIngestion();
    expect(tokenStore.getToken).not.toHaveBeenCalled();
    expect(ingester.ingestTwitterGrowth).not.toHaveBeenCalled();
    expect(norm.upsertGrowthSnapshot).not.toHaveBeenCalled();
    expect(warned('TPIG_AGREEMENT_REQUIRED:social:x:required')).toBe(true);
    expect(db.writes()).toEqual([]);
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await runDailyGrowthIngestion();
    expect(norm.upsertGrowthSnapshot).toHaveBeenCalled();
  });
});

describe('analytics ingestion: pending post polls (runPendingPostPolls)', () => {
  beforeEach(() => db.set('post_analytics_polls', {
    id: 'poll-1', scheduled_post_id: 'sp-1', social_account_id: 'acc-1', platform: 'linkedin', platform_post_id: 'pp-1', company_id: ORG, user_id: 'x', attempts: 0,
  }));
  it('mode unset: polls the provider as today; TPIG ledger never read', async () => {
    await runPendingPostPolls();
    expect(ingester.ingestLinkedInPost).toHaveBeenCalled();
    expect(norm.markPollDone).toHaveBeenCalledWith('poll-1');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('enforce, no acceptance: no token read, no provider call; the poll is recorded as a failed attempt (not deleted)', async () => {
    enforceNone();
    await runPendingPostPolls();
    expect(tokenStore.getToken).not.toHaveBeenCalled();
    expect(ingester.ingestLinkedInPost).not.toHaveBeenCalled();
    expect(norm.markPollFailed).toHaveBeenCalledWith('poll-1', 1);
    expect(norm.markPollDone).not.toHaveBeenCalled();
    expect(warned('TPIG_AGREEMENT_REQUIRED:social:linkedin')).toBe(true);
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await runPendingPostPolls();
    expect(ingester.ingestLinkedInPost).toHaveBeenCalled();
  });
});

describe('engagement polling (processEngagementPollingJob -> ingestComments)', () => {
  beforeEach(() => {
    db.set('scheduled_posts', { id: 'sp-9', social_accounts: { company_id: ORG } });
    queries.getScheduledPost.mockResolvedValue({ id: 'sp-9', platform: 'youtube', platform_post_id: 'yt-1', social_account_id: 'acc-9' });
    tokenStore.getToken.mockResolvedValue(null); // today: "no access token" -> failure; reached only past the gate
  });
  it('mode unset: reaches the account token as today; TPIG ledger never read', async () => {
    const r = await processEngagementPollingJob();
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-9');
    expect(r.failures_count).toBe(1);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    // off mode: the central gate is not consulted, and the TPIG gate resolves no company. PL-265 (YT-01): a YouTube
    // comment read is metered under the account's company, so ingestComments resolves it exactly ONCE for the meter
    // (YouTube only; any other platform resolves nothing in off mode - see the control below).
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledTimes(1);
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledWith({ socialAccountId: 'acc-9' });
    expect(assertSpy).not.toHaveBeenCalled();
  });
  it('mode unset, a NON-YouTube post: the company is not resolved at all (no extra read; PL-265 is YouTube only)', async () => {
    queries.getScheduledPost.mockResolvedValue({ id: 'sp-9', platform: 'linkedin', platform_post_id: 'li-1', social_account_id: 'acc-9' });
    await processEngagementPollingJob();
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-9');
    expect(orgResolver.resolvePublishingOrganization).not.toHaveBeenCalled();
    expect(assertSpy).not.toHaveBeenCalled();
  });
  it('enforce: the company is derived from the post own social account (never the caller)', async () => {
    enforceAll();
    await processEngagementPollingJob();
    expect(orgResolver.resolvePublishingOrganization).toHaveBeenCalledWith({ socialAccountId: 'acc-9' });
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'social:youtube' });
  });
  it('enforce, no acceptance: skipped with the reason; the token is never read', async () => {
    enforceNone();
    const r = await processEngagementPollingJob();
    expect(tokenStore.getToken).not.toHaveBeenCalled();
    expect(r.failures_count).toBe(1);
    expect(warned('[engagementPolling] ingest failed for sp-9')).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[1]).includes('TPIG_AGREEMENT_REQUIRED:social:youtube'))).toBe(true);
  });
  it('enforce, accepted: reaches the token (control)', async () => {
    enforceAll();
    await processEngagementPollingJob();
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-9');
  });
});

describe('WhatsApp broadcast (processBatch)', () => {
  beforeEach(() => {
    db.set('whatsapp_broadcasts', { id: 'b-1', company_id: ORG, social_account_id: 'wa-acc', message_type: 'text' });
    db.set('social_accounts', { id: 'wa-acc', company_id: ORG, phone_number_id: 'pn-1' });
  });
  it('mode unset: reads the token as today; TPIG ledger never read', async () => {
    await processBatch('b-1', ['r-1']);
    expect(metaAuth.getValidAccessToken).toHaveBeenCalledWith('wa-acc');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'social:whatsapp' });
  });
  it('enforce, no acceptance: the batch fails visibly; no token read, nothing sent, recipients untouched', async () => {
    enforceNone();
    await expect(processBatch('b-1', ['r-1'])).rejects.toThrow('WhatsApp broadcast blocked: TPIG_AGREEMENT_REQUIRED:social:whatsapp:required');
    expect(metaAuth.getValidAccessToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.writes()).toEqual([]);
  });
  it('enforce, accepted: proceeds (control)', async () => {
    enforceAll();
    await processBatch('b-1', ['r-1']);
    expect(metaAuth.getValidAccessToken).toHaveBeenCalled();
  });
});

describe('ingestComments called DIRECTLY (scheduler batch, LinkedIn workspace, /api/social/comments): gated with no caller input', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ingestComments } = require('../../services/engagementIngestionService');
  beforeEach(() => {
    queries.getScheduledPost.mockResolvedValue({ id: 'sp-7', platform: 'linkedin', platform_post_id: 'li-7', social_account_id: 'acc-7' });
    tokenStore.getToken.mockResolvedValue(null);
  });
  it('mode unset: unchanged (token read), no company resolution, ledger never read', async () => {
    await ingestComments('sp-7');
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-7');
    expect(orgResolver.resolvePublishingOrganization).not.toHaveBeenCalled();
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
  });
  it('enforce, no acceptance: refused with the reason; token never read', async () => {
    enforceNone();
    const r = await ingestComments('sp-7');
    expect(r).toMatchObject({ success: false, ingested: 0 });
    expect(r.error).toContain('TPIG_AGREEMENT_REQUIRED:social:linkedin');
    expect(tokenStore.getToken).not.toHaveBeenCalled();
  });
  it('enforce, company unresolvable from the account: fails closed even with everything accepted', async () => {
    enforceAll();
    orgResolver.resolvePublishingOrganization.mockResolvedValueOnce(null);
    const r = await ingestComments('sp-7');
    expect(r.error).toContain('tenant_unresolved');
    expect(tokenStore.getToken).not.toHaveBeenCalled();
  });
  it('enforce, unreadable company lookup: fails closed', async () => {
    enforceAll();
    orgResolver.resolvePublishingOrganization.mockRejectedValueOnce(new Error('read failed'));
    const r = await ingestComments('sp-7');
    expect(r.error).toContain('tenant_unresolved');
  });
  it('enforce, accepted: token read (control)', async () => {
    enforceAll();
    await ingestComments('sp-7');
    expect(tokenStore.getToken).toHaveBeenCalledWith('acc-7');
  });
});
