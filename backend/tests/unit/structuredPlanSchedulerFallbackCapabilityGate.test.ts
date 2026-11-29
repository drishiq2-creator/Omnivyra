/**
 * BOLT-CAP-1 sink gate — scheduleStructuredPlan's fallback daily-plan path
 * (generateContent off / block processor threw) bulk-inserts scheduled_posts
 * built by scheduleFromDailyPlans. A row whose PLANNED (platform,
 * content_type) the capability authority refuses must never reach that
 * insert, must not be rerouted, and must be reported via skipped_platforms.
 *
 * Boundaries mocked: DB (per-table chainable builder), platform catalog /
 * rules, scheduler enqueue, queue health, orchestration (dynamic import →
 * legacy eligibility), eligibility service (eligible).
 */

type Row = Record<string, any>;
const inserts: Array<{ table: string; payload: any }> = [];
let tables: Record<string, any> = {};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn((table: string) => {
    let mode: 'select' | 'insert' | 'update' = 'select';
    let insertPayload: any = null;
    const result = () => {
      if (mode === 'insert') {
        inserts.push({ table, payload: insertPayload });
        const rows = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((p: any, i: number) => ({
          id: `sp-${inserts.length}-${i}`, user_id: p.user_id, social_account_id: p.social_account_id, scheduled_for: p.scheduled_for,
        }));
        return { data: Array.isArray(insertPayload) ? rows : rows[0], error: null };
      }
      if (mode === 'update') return { data: null, error: null };
      const v = tables[table];
      return typeof v === 'function' ? v() : { data: v ?? null, error: null };
    };
    const api: any = {};
    for (const op of ['select', 'eq', 'neq', 'in', 'is', 'or', 'order', 'limit', 'gte', 'lte', 'lt', 'gt', 'not', 'range']) {
      api[op] = jest.fn(() => api);
    }
    api.insert = jest.fn((p: any) => { mode = 'insert'; insertPayload = p; return api; });
    api.update = jest.fn(() => { mode = 'update'; return api; });
    api.upsert = jest.fn(() => { mode = 'update'; return api; });
    api.single = jest.fn(async () => {
      const r = result();
      return { ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data };
    });
    api.maybeSingle = api.single;
    api.then = (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject);
    return api;
  }),
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: jest.fn(() => { throw new Error('direct supabase not expected'); }) } }));
jest.mock('../../services/platformIntelligenceService', () => ({
  listPlatformCatalog: jest.fn(async () => ({
    platforms: ['linkedin', 'instagram', 'reddit', 'x'].map((k) => ({ canonical_key: k, name: k })),
  })),
  getPlatformRules: jest.fn(async () => ({ content_rules: [] })),
}));
jest.mock('../../scheduler/schedulerService', () => ({ enqueueScheduledPostAt: jest.fn(async () => 'enqueued') }));
jest.mock('../../services/queueHealth', () => ({ isQueueOperational: jest.fn(async () => false) }));
jest.mock('../../services/orchestration', () => ({
  enforceSchedulerEligibility: jest.fn(async () => { throw new Error('orchestration off in test'); }),
  resolveExecutionEnqueue: jest.fn(async () => { throw new Error('orchestration off in test'); }),
}));
jest.mock('../../services/campaignScheduleEligibilityService', () => ({
  evaluateScheduleEligibility: jest.fn(() => ({ eligible: true, blocked: [], reasons: [] })),
}));
jest.mock('../../services/campaign/plannerMetrics', () => ({
  emitPlannerDrop: jest.fn(),
  emitLifecycleTransition: jest.fn(),
  emitPlannerRegeneration: jest.fn(),
}));

import { scheduleStructuredPlan } from '../../services/structuredPlanScheduler';
import { emitPlannerDrop } from '../../services/campaign/plannerMetrics';
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';

const PLAN = { weeks: [{ week: 1, week_number: 1, theme: 'Launch', platform_allocation: { linkedin: 1 }, content_type_mix: ['post'] }] } as any;

function planRow(over: Row): Row {
  return {
    id: `row-${over.platform}-${over.content_type}`,
    campaign_id: 'camp-1',
    week_number: 1,
    day_of_week: 'Monday',
    date: '2099-01-05',
    scheduled_time: '09:00',
    topic: `Topic ${over.platform}`,
    title: `Topic ${over.platform}`,
    content: JSON.stringify({ generated_content: `Finalized body for ${over.platform} ${over.content_type}.`, content_status: 'finalized' }),
    content_status: 'finalized',
    intent_type: 'text',
    ...over,
  };
}

function setTenant(opts: { userId: string; companyId: string; accounts: Array<{ id: string; platform: string }>; rows: Row[] }) {
  tables = {
    campaigns: { id: 'camp-1', user_id: opts.userId, company_id: opts.companyId, start_date: '2099-01-05' },
    campaign_versions: { company_id: opts.companyId, version: 1 },
    user_company_roles: { user_id: opts.userId },
    social_accounts: opts.accounts.map((a) => ({ ...a, is_active: true, user_id: opts.userId, company_id: opts.companyId })),
    daily_content_plans: opts.rows,
    scheduled_posts: [],
  };
}

const run = () => scheduleStructuredPlan(PLAN, 'camp-1', { generateContent: false } as any) as Promise<any>;

beforeEach(() => {
  inserts.length = 0;
  (emitPlannerDrop as jest.Mock).mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});

describe('BOLT-CAP-1 — premises', () => {
  test('pairs used below', () => {
    expect(isValidPlatformFormatPair('instagram', 'post')).toBe(false);
    expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('linkedin', 'post')).toBe(true);
  });
});

describe('BOLT-CAP-1 — structured scheduler fallback daily-plan sink gate', () => {
  const postedPairs = () =>
    inserts.filter((i) => i.table === 'scheduled_posts').flatMap((i) => (Array.isArray(i.payload) ? i.payload : [i.payload]))
      .map((p: any) => `${p.platform}`);

  test('unsupported rows never reach the bulk insert; supported rows still schedule; refusals reported', async () => {
    setTenant({
      userId: 'user-1', companyId: 'co-1',
      accounts: [{ id: 'acc-li', platform: 'linkedin' }, { id: 'acc-ig', platform: 'instagram' }, { id: 'acc-rd', platform: 'reddit' }],
      rows: [
        planRow({ platform: 'linkedin', content_type: 'post' }),
        planRow({ platform: 'instagram', content_type: 'post' }),
        planRow({ platform: 'reddit', content_type: 'carousel' }),
      ],
    });
    const result = await run();
    expect(postedPairs()).toEqual(['linkedin']);
    expect(result.scheduled_count).toBe(1);
    expect(result.skipped_platforms).toEqual(expect.arrayContaining(['instagram', 'reddit']));
    expect(emitPlannerDrop).toHaveBeenCalledWith('platform_blocked', 1, 'weekly');
  });

  test('supported rows schedule (control)', async () => {
    setTenant({
      userId: 'user-1', companyId: 'co-1',
      accounts: [{ id: 'acc-li', platform: 'linkedin' }],
      rows: [planRow({ platform: 'linkedin', content_type: 'post' })],
    });
    const result = await run();
    expect(postedPairs()).toEqual(['linkedin']);
    expect(result.scheduled_count).toBe(1);
  });

  test("tenant isolation: tenant A's linkedin account cannot make tenant B's instagram post schedule", async () => {
    setTenant({ userId: 'user-A', companyId: 'co-A', accounts: [{ id: 'acc-A', platform: 'linkedin' }], rows: [planRow({ platform: 'linkedin', content_type: 'post' })] });
    const resA = await run();
    expect(resA.scheduled_count).toBe(1);
    inserts.length = 0;
    setTenant({ userId: 'user-B', companyId: 'co-B', accounts: [{ id: 'acc-B', platform: 'instagram' }], rows: [planRow({ platform: 'instagram', content_type: 'post' })] });
    const resB = await run();
    expect(postedPairs()).toEqual([]);
    expect(resB.scheduled_count).toBe(0);
    expect(resB.skipped_platforms).toContain('instagram');
  });
});
