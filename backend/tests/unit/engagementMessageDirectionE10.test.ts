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
 * The table is an in-memory fake that emulates the column default and upsert's merge-on-conflict.
 */
type Row = Record<string, any>;
const db: {
  engagement_messages: Row[];
  writes: Array<{ op: string; table: string; payload: unknown }>;
  /** G N-1: runs right after an upsert has answered (a concurrent writer acting inside the race window). */
  afterUpsert: (() => void) | null;
} = { engagement_messages: [], writes: [], afterUpsert: null };
let nextId = 1;

function table(name: string) {
  const filters: Array<[string, unknown]> = [];
  let op: 'select' | 'upsert' | 'update' = 'select';
  let payload: Row | null = null;
  let conflictKeys: string[] = [];
  const matches = (r: Row) => filters.every(([k, v]) => r[k] === v);
  const run = (): { data: any; error: null } => {
    if (name !== 'engagement_messages') return { data: null, error: null };
    if (op === 'upsert' && payload) {
      db.writes.push({ op, table: name, payload: { ...payload } });
      const existing = db.engagement_messages.find((r) => conflictKeys.every((k) => r[k] === payload![k]));
      let answer: Row;
      if (existing) { Object.assign(existing, payload); answer = { ...existing }; } else {
        const row: Row = { id: `m-${nextId++}`, direction: 'inbound', status: 'sent', ...payload }; // column defaults
        db.engagement_messages.push(row);
        answer = { ...row };
      }
      if (db.afterUpsert) db.afterUpsert();
      return { data: answer, error: null };
    }
    if (op === 'update' && payload) {
      db.writes.push({ op, table: name, payload: { ...payload } });
      const hit = db.engagement_messages.filter(matches);
      for (const r of hit) Object.assign(r, payload);
      return { data: hit.map((r) => ({ ...r })), error: null };
    }
    const hit = db.engagement_messages.filter(matches);
    return { data: hit[0] ? { ...hit[0] } : null, error: null };
  };
  const b: any = {
    upsert: (row: Row, opts?: { onConflict?: string }) => { op = 'upsert'; payload = row; conflictKeys = String(opts?.onConflict ?? '').split(',').filter(Boolean); return b; },
    update: (patch: Row) => { op = 'update'; payload = patch; return b; },
    select: () => b,
    eq: (k: string, v: unknown) => { filters.push([k, v]); return b; },
    single: async () => run(),
    maybeSingle: async () => run(),
    then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
  };
  return b;
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (n: string) => table(n) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (n: string) => table(n) } }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn(async () => undefined) }));
jest.mock('../../queue/bullmqClient', () => ({ getConversationMemoryRebuildQueue: jest.fn(() => ({})) }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: jest.fn(async () => undefined) }));

import { insertMessage } from '../../services/engagementNormalizationService';

const base = {
  thread_id: 't-1', source_id: 's-1', author_id: 'a-1', platform: 'linkedin', platform_message_id: 'urn:li:comment:1',
  message_type: 'comment' as const, content: 'Great post',
};

beforeEach(() => { db.engagement_messages = []; db.writes = []; db.afterUpsert = null; nextId = 1; });

describe('E-10: insertMessage never leaves a social row at the non-canonical default direction', () => {
  it('a NEW LinkedIn message is stored as incoming (not the column default inbound)', async () => {
    const id = await insertMessage(base);
    expect(id).toBe('m-1');
    expect(db.engagement_messages).toHaveLength(1);
    expect(db.engagement_messages[0].direction).toBe('incoming');
  });

  it('CONTROL (scenario exists): the write itself states no direction, so the default inbound is what the insert produced', async () => {
    await insertMessage(base);
    const upsert = db.writes.find((w) => w.op === 'upsert');
    expect(upsert).toBeDefined();
    expect((upsert!.payload as Row).direction).toBeUndefined();
  });

  it('CONTROL: a re-sync of a row already marked outgoing (mark-self) leaves it outgoing', async () => {
    db.engagement_messages.push({ id: 'm-own', thread_id: 't-1', platform: 'linkedin', platform_message_id: 'urn:li:comment:1', direction: 'outgoing' });
    const id = await insertMessage(base);
    expect(id).toBe('m-own');
    expect(db.engagement_messages[0].direction).toBe('outgoing');
    expect(db.writes.filter((w) => w.op === 'update')).toHaveLength(0);
  });

  it('a re-sync of a legacy row stored at inbound normalises it to incoming', async () => {
    db.engagement_messages.push({ id: 'm-old', thread_id: 't-1', platform: 'linkedin', platform_message_id: 'urn:li:comment:1', direction: 'inbound' });
    await insertMessage(base);
    expect(db.engagement_messages[0].direction).toBe('incoming');
  });

  it('CONTROL: WhatsApp keeps its own inbound/outbound vocabulary', async () => {
    await insertMessage({ ...base, platform: 'whatsapp', platform_message_id: 'wamid.1' });
    expect(db.engagement_messages[0].direction).toBe('inbound');
  });

  describe('G N-1: race - mark-self sets the row outgoing between the upsert and the normalising update', () => {
    const markSelfInsideWindow = () => {
      db.afterUpsert = () => {
        const r = db.engagement_messages.find((x) => x.id === 'm-1');
        if (r) r.direction = 'outgoing'; // mark-self / backfill-self-signals, committed after the upsert answered
      };
    };

    it('scenario exists: the upsert answered inbound and the normalising update WAS issued after mark-self', async () => {
      markSelfInsideWindow();
      await insertMessage(base);
      const ops = db.writes.map((w) => w.op);
      expect(ops).toEqual(['upsert', 'update']);             // the update ran inside the window
      expect(db.writes[1].payload).toEqual({ direction: 'incoming' });
    });

    it('the row STAYS outgoing (the update is conditional on direction = inbound)', async () => {
      markSelfInsideWindow();
      const id = await insertMessage(base);
      expect(id).toBe('m-1');
      expect(db.engagement_messages[0].direction).toBe('outgoing');
    });

    it('CONTROL: without the concurrent mark-self the same row is normalised to incoming', async () => {
      await insertMessage(base);
      expect(db.engagement_messages[0].direction).toBe('incoming');
    });
  });
});
