/**
 * WA-13 — enqueueBroadcast paged `pending` recipients by OFFSET, unordered, while the
 * batches it had just queued (batch 0 has no delay) were moving rows out of `pending`.
 * The set shrank under the offset and recipients were never queued.
 *
 * Real enqueueBroadcast on a fake database (helpers/fakeWhatsappDb.ts); the queue is a
 * recording fake that, like a free worker, completes each batch as soon as it is queued.
 */

const mockBatches: Array<{ ids: string[]; jobId: string; delay: number; chain?: unknown }> = [];

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => require('../helpers/fakeWhatsappDb').fakeTable(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => require('../helpers/fakeWhatsappDb').fakeTable(t) } }));
jest.mock('../../auth/metaAuthService', () => ({ getValidAccessToken: async () => 'test-token' }));
jest.mock('../../services/whatsappTemplateService', () => ({ getActiveTemplate: async () => ({}) }));
jest.mock('../../queue/contentGenerationQueues', () => ({ getContentQueue: () => ({}) }));
jest.mock('../../services/whatsappRateLimiter', () => ({
  checkAndConsume: async () => ({ allowed: true, tier: 'TIER_1' }),
  getBroadcastChunkStrategy: () => ({ batch_size: 2, delay_ms: 1000 }),
}));
jest.mock('../../middleware/queueBackpressure', () => ({
  enqueueOrThrow: async (_q: unknown, _n: unknown, _j: unknown, data: { recipient_ids: string[]; held_chain?: unknown }, opts: { jobId: string; delay: number }) => {
    mockBatches.push({ ids: data.recipient_ids, jobId: opts.jobId, delay: opts.delay, chain: data.held_chain });
    const { fakeDb } = require('../helpers/fakeWhatsappDb');
    for (const r of fakeDb.tables.whatsapp_broadcast_recipients) {
      if (data.recipient_ids.includes(r.id)) r.status = 'sent';
    }
    return { id: opts.jobId };
  },
}));

import { fakeDb, failNext, resetFakeDb } from '../helpers/fakeWhatsappDb';
import { enqueueBroadcast } from '../../services/whatsappBroadcastService';

const seed = (ids: string[], over: Record<string, unknown> = {}) => resetFakeDb({
  whatsapp_broadcasts: [{ id: 'b1', company_id: 'co-a', social_account_id: 'sa-1', message_type: 'template', template_name: 'hello', status: 'draft' }],
  // The sender account belongs to the broadcast's company (round 3's
  // assertOwnedSenderAccount runs before any recipient read, CR-X-01).
  social_accounts: [{ id: 'sa-1', company_id: 'co-a', phone_number_id: 'pn-1' }],
  whatsapp_broadcast_recipients: ids.map((id) => ({ id, broadcast_id: 'b1', status: 'pending', ...over })),
});
const queued = () => mockBatches.flatMap((b) => b.ids);

beforeEach(() => { mockBatches.length = 0; });

// Launch gate (b3, 11-18): WhatsApp is default-OFF on main (WHATSAPP_CONNECT_ENABLED === 'true' only).
// This suite exercises the ENABLED behaviour, so it turns the gate on for this file and restores it after;
// the OFF behaviour is pinned in whatsappConnectGate.test.ts.
const PRIOR_WA_GATE = process.env.WHATSAPP_CONNECT_ENABLED;
beforeAll(() => { process.env.WHATSAPP_CONNECT_ENABLED = 'true'; });
afterAll(() => {
  if (PRIOR_WA_GATE === undefined) delete process.env.WHATSAPP_CONNECT_ENABLED;
  else process.env.WHATSAPP_CONNECT_ENABLED = PRIOR_WA_GATE;
});

describe('enqueueBroadcast', () => {
  it('queues every pending recipient once, however fast the first batches complete', async () => {
    seed(['r1', 'r2', 'r3', 'r4', 'r5']);
    await enqueueBroadcast('b1', 'free');
    expect([...queued()].sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(queued()).toHaveLength(5);
  });

  it('batches are deterministic: the same recipients in the same order for the same set', async () => {
    seed(['r5', 'r3', 'r1', 'r4', 'r2']);
    await enqueueBroadcast('b1', 'free');
    expect(mockBatches.map((b) => b.ids)).toEqual([['r1', 'r2'], ['r3', 'r4'], ['r5']]);
    // RETARGETED (G-S NO on b0fbc4dae, BLOCKING 2a): one fresh run token per enqueue, so a re-enqueue is never
    // deduped by BullMQ against a kept job; within a run the batch index still orders the jobs.
    const token = /^wa-batch-b1-(.+)-0$/.exec(mockBatches[0].jobId)?.[1];
    expect(token).toBeTruthy();
    expect(mockBatches.map((b) => b.jobId)).toEqual([0, 1, 2].map((n) => `wa-batch-b1-${token}-${n}`));
    expect(mockBatches.map((b) => b.delay)).toEqual([0, 1000, 2000]);
  });

  it('reads past a single page of the row limit', async () => {
    const ids = Array.from({ length: 2_300 }, (_, i) => `r${String(i).padStart(5, '0')}`);
    seed(ids);
    await enqueueBroadcast('b1', 'free');
    expect(queued()).toHaveLength(2_300);
    expect(new Set(queued()).size).toBe(2_300);
  });

  it('only pending recipients of this broadcast', async () => {
    seed(['r1', 'r2']);
    fakeDb.tables.whatsapp_broadcast_recipients.push(
      { id: 'r3', broadcast_id: 'b1', status: 'sent' },
      { id: 'r4', broadcast_id: 'other', status: 'pending' },
    );
    await enqueueBroadcast('b1', 'free');
    expect(queued()).toEqual(['r1', 'r2']);
  });

  it('G-S BLOCKING 2a: a second enqueue of the same broadcast gets DIFFERENT jobIds (never a silent BullMQ dedup)', async () => {
    seed(['r1']);
    await enqueueBroadcast('b1', 'free');
    fakeDb.tables.whatsapp_broadcast_recipients[0].status = 'pending';   // e.g. held, then re-enqueued
    await enqueueBroadcast('b1', 'free');
    expect(mockBatches).toHaveLength(2);
    expect(mockBatches[0].jobId).not.toBe(mockBatches[1].jobId);
  });

  it('G-S 2 (fix4 b): every batch of one enqueue carries the SAME held_chain (the run token); a new enqueue a new one', async () => {
    seed(['r1', 'r2', 'r3']);
    await enqueueBroadcast('b1', 'free');
    const first = mockBatches.map((b) => b.chain);
    expect(first).toHaveLength(2);
    expect(typeof first[0]).toBe('string');
    expect(new Set(first).size).toBe(1);
    for (const r of fakeDb.tables.whatsapp_broadcast_recipients) r.status = 'pending';
    mockBatches.length = 0;
    await enqueueBroadcast('b1', 'free');
    expect(mockBatches[0].chain).not.toBe(first[0]);
  });

  it('G-S BLOCKING 2b: enqueue never overwrites governance_held (only a run with no held recipient releases it)', async () => {
    seed(['r1']);
    fakeDb.tables.whatsapp_broadcasts[0].status = 'governance_held';
    await enqueueBroadcast('b1', 'free');
    expect(fakeDb.tables.whatsapp_broadcasts[0].status).toBe('governance_held');
  });

  it('CONTROL: a draft broadcast is set running by the enqueue', async () => {
    seed(['r1']);
    await enqueueBroadcast('b1', 'free');
    expect(fakeDb.tables.whatsapp_broadcasts[0].status).toBe('running');
  });

  it('a failed recipient read fails the enqueue rather than marking a partial broadcast running', async () => {
    seed(['r1', 'r2', 'r3']);
    failNext('whatsapp_broadcast_recipients', 'select', 1);   // the pending count reads first
    await expect(enqueueBroadcast('b1', 'free')).rejects.toThrow(/recipients unreadable/);
    expect(mockBatches).toHaveLength(0);
    expect(fakeDb.tables.whatsapp_broadcasts[0].status).toBe('draft');
  });
});
