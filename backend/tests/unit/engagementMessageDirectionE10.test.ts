/**
 * E-10 - engagement_messages.direction: the non-canonical 'inbound' on a LinkedIn row.
 *
 * Canonical values for social engagement messages are 'incoming' / 'outgoing' (extension DM/comment writers,
 * reply.ts, bulkEngagementService, engagementOutboundMirrorService, mark-self; readers key on 'outgoing').
 * WhatsApp alone uses 'inbound' / 'outbound' (whatsappWebhookProcessor + pages/whatsapp/inbox.tsx).
 *
 * THE DEFECT: engagementNormalizationService.insertMessage (official-API comment sync, community sync, the legacy
 * extension-event ingestion) never states a direction, so a NEW row takes the column default 'inbound'
 * (supabase/_schema/baseline.sql engagement_messages.direction DEFAULT 'inbound').
 *
 * NOW: a non-WhatsApp row that the write left at the default 'inbound' is normalised to 'incoming'. A row someone
 * already marked 'outgoing' (mark-self, backfill-self-signals) is never touched by a re-sync.
 *
 * NP-3 (2026-12-10, migration 20270316000120): the normalisation MOVED INTO THE WRITE. insertMessage is now one call of
 * public.merge_engagement_message, whose single INSERT .. ON CONFLICT statement gives a NEW social row 'incoming'
 * (WhatsApp 'inbound'), never downgrades 'outgoing' / 'outbound', and normalises a legacy 'inbound' row on re-sync.
 * Those column rules run in SQL and are pinned against real PostgreSQL in
 * backend/tests/realschema/np3_merge_engagement_message.test.ts ('E-10 inside the statement', 'outgoing / company is
 * never downgraded'). The G N-1 race (mark-self committing between the upsert and the follow-up UPDATE) no longer
 * exists: there is no second write. This suite pins the TypeScript side of that contract.
 */
type Row = Record<string, any>;
const rpc: Array<{ fn: string; args: any }> = [];
const tableWrites: Array<{ table: string; op: string }> = [];

function table(name: string) {
  const b: any = {};
  for (const m of ['select', 'eq', 'is', 'in']) b[m] = () => b;
  for (const op of ['insert', 'update', 'upsert', 'delete']) b[op] = () => { tableWrites.push({ table: name, op }); return b; };
  b.single = async () => ({ data: null, error: null });
  b.maybeSingle = async () => ({ data: null, error: null });
  b.then = (res: any, rej: any) => Promise.resolve({ data: null, error: null }).then(res, rej);
  return b;
}

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (n: string) => table(n),
  ownedDbRpc: async (fn: string, args: any) => { rpc.push({ fn, args }); return { data: [{ id: 'm-1', thread_id: args.p.thread_id }], error: null }; },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (n: string) => table(n) } }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn(async () => undefined) }));
jest.mock('../../queue/bullmqClient', () => ({ getConversationMemoryRebuildQueue: jest.fn(() => ({})) }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: jest.fn(async () => undefined) }));
jest.mock('../../services/responsePerformanceService', () => ({ incrementReplyFollowup: jest.fn(async () => undefined) }));

import * as fs from 'fs';
import * as path from 'path';
import { insertMessage } from '../../services/engagementNormalizationService';

const base = {
  thread_id: 't-1', source_id: 's-1', author_id: 'a-1', platform: 'linkedin', platform_message_id: 'urn:li:comment:1',
  message_type: 'comment' as const, content: 'Great post',
};
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const REPO = path.resolve(__dirname, '../../..');

beforeEach(() => { rpc.length = 0; tableWrites.length = 0; });

describe('E-10 (NP-3): direction is decided inside the one merge statement', () => {
  it('a write with no decided direction states none, so the merge applies the E-10 rule', async () => {
    expect(await insertMessage(base)).toBe('m-1');
    expect(rpc).toHaveLength(1);
    expect(rpc[0].fn).toBe('merge_engagement_message');
    expect('direction' in rpc[0].args.p).toBe(false);
  });

  it('CONTROL: a direction decided from evidence (X DM sender) is passed through as given', async () => {
    await insertMessage({ ...base, direction: 'outgoing' });
    expect(rpc[0].args.p.direction).toBe('outgoing');
  });

  it('G N-1 is gone by construction: no write to engagement_messages besides the merge, no follow-up UPDATE', async () => {
    await insertMessage(base);
    await flush();
    expect(tableWrites.filter((w) => w.table === 'engagement_messages')).toEqual([]);
  });

  it('the SQL rule is pinned on real PostgreSQL (the realschema suite exists and names the cases)', () => {
    const rs = fs.readFileSync(path.join(REPO, 'backend/tests/realschema/np3_merge_engagement_message.test.ts'), 'utf8');
    expect(rs).toContain('E-10 inside the statement');
    expect(rs).toContain('outgoing / company is never downgraded');
    const sql = fs.readFileSync(path.join(REPO, 'supabase/migrations/20270316000120_merge_engagement_message.sql'), 'utf8');
    expect(sql).toMatch(/WHEN m\.direction IN \('outgoing', 'outbound'\) THEN m\.direction/);
    expect(sql).toMatch(/WHEN m\.direction = 'inbound' AND m\.platform <> 'whatsapp' THEN 'incoming'/);
  });
});
