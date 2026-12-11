/**
 * NP-3 G follow-up F3 (CT 2026-12-11): modules/extension/services/extensionIngestionAdapter.ts wrote with
 * insertMessage and then handed lead detection the thread IT resolved. Since package 3 the writer can merge the
 * message into an existing row of ANOTHER thread of the tenant (ENG-004) and returns that row's thread: a lead
 * written against the resolved thread points at a thread that does not hold the message. The adapter now writes
 * with mergeMessage and uses the RETURNED thread for leads and for its result.
 * (No importer of this module on origin/main fe3acbff5: the fix keeps a dormant path honest; no live path changes.)
 */
import { EventType } from '../../../modules/extension/types/extension.types';

const mockLeads = jest.fn(async (..._a: unknown[]) => undefined);
const mockMerge = jest.fn();
const mockInsert = jest.fn();
const mockAnalyze = jest.fn(async (..._a: unknown[]) => undefined);

jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const b: any = { select: () => b, eq: () => b, maybeSingle: async () => ({ data: null, error: null }) };
      return b;
    },
  },
}));
jest.mock('../../services/engagementNormalizationService', () => ({
  resolveSource: async () => 's-1',
  resolveThread: async () => 't-resolved',
  resolveAuthor: async () => 'a-1',
  insertMessage: (...a: unknown[]) => mockInsert(...a),
  mergeMessage: (...a: unknown[]) => mockMerge(...a),
}));
jest.mock('../../services/leadDetectionService', () => ({ processMessageForLeads: (...a: unknown[]) => mockLeads(...a) }));
jest.mock('../../services/engagementConversationIntelligenceService', () => ({ analyzeMessage: (...a: unknown[]) => mockAnalyze(...a) }));
jest.mock('../../../modules/extension/services/extensionEventService', () => ({
  extensionEventService: { markProcessed: jest.fn(async () => undefined) },
}));

import { ingestExtensionEvent } from '../../../modules/extension/services/extensionIngestionAdapter';

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const event = {
  platform: 'linkedin', event_type: EventType.COMMENT, platform_message_id: 'li-c-1', org_id: 'org-1', user_id: 'u-1',
  source: 'extension', timestamp: Date.parse('2026-12-10T08:00:00Z'),
  data: { thread_id: 'post-1', author_id: 'p-1', author_name: 'Ann', content: 'hello' },
} as any;

beforeEach(() => {
  mockLeads.mockClear();
  mockAnalyze.mockClear();
  mockMerge.mockReset().mockResolvedValue({ id: 'm-9', thread_id: 't-existing' });
  mockInsert.mockReset().mockResolvedValue('m-9');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('F3: the extension adapter uses the thread the writer RETURNED', () => {
  it('CRITICAL lead detection and the result carry the returned thread (ENG-004 merged into another thread)', async () => {
    const r = await ingestExtensionEvent(event, 'ev-1');
    await flush();
    expect(mockMerge).toHaveBeenCalledTimes(1); // scenario exists: the write went through the merge writer
    expect(mockLeads).toHaveBeenCalledTimes(1);
    expect((mockLeads.mock.calls[0][0] as any).thread_id).toBe('t-existing');
    expect((mockLeads.mock.calls[0][0] as any).message_id).toBe('m-9');
    expect(r).toMatchObject({ thread_id: 't-existing', message_id: 'm-9' });
  });

  it('the write is the merge writer, once; insertMessage is not used', async () => {
    await ingestExtensionEvent(event, 'ev-1');
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockMerge.mock.calls[0][0]).toMatchObject({ thread_id: 't-resolved', platform_message_id: 'li-c-1', message_type: 'comment' });
  });

  it('CONTROL: a failed merge (null) triggers no lead and reports no message', async () => {
    mockMerge.mockResolvedValue(null);
    const r = await ingestExtensionEvent(event, 'ev-1');
    await flush();
    expect(mockMerge).toHaveBeenCalledTimes(1);
    expect(mockLeads).not.toHaveBeenCalled();
    expect(mockAnalyze).not.toHaveBeenCalled();
    expect((r as any).message_id ?? null).toBeNull();
  });
});

describe('F3 gate fix: analyzeMessage gets the tenant (ENG-004 G-04 made it required; without it the call is refused)', () => {
  it('CRITICAL the returned message is analysed with the event org', async () => {
    await ingestExtensionEvent(event, 'ev-1');
    await flush();
    expect(mockAnalyze).toHaveBeenCalledTimes(1); // scenario exists: the analysis was triggered
    expect(mockAnalyze.mock.calls[0]).toEqual(['m-9', 'org-1']);
  });
});
