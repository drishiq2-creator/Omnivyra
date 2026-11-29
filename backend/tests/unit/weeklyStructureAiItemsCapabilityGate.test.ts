/**
 * BOLT-CAP-1 follow-up: capability gate on AI-provided execution_items.
 * Harness (mocks + fixtures) copied from generateWeeklyStructureCharacterization.test.ts.
 */

// ── DB mock: chainable builder, scripted per table ──
type DbCall = { table: string; op: string; args: unknown[] };
const dbLog: DbCall[] = [];
let dbResponders: Record<string, (chain: DbCall[]) => unknown> = {};

jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const chain: DbCall[] = [];
      const record = (op: string, ...args: unknown[]) => {
        const c = { table, op, args };
        chain.push(c);
        dbLog.push(c);
      };
      const builder: any = {};
      for (const op of ['select', 'update', 'delete', 'insert', 'upsert', 'eq', 'neq', 'in', 'lt', 'gt', 'order', 'limit']) {
        builder[op] = (...args: unknown[]) => { record(op, ...args); return builder; };
      }
      builder.maybeSingle = () => { record('maybeSingle'); return builder; };
      builder.single = () => { record('single'); return builder; };
      builder.then = (resolve: any, reject: any) => {
        const responder = dbResponders[table];
        const out = responder ? responder(chain) : { data: null, error: null };
        return Promise.resolve(out).then(resolve, reject);
      };
      return builder;
    },
  },
}));

jest.mock('../../db/campaignVersionStore', () => ({
  getLatestCampaignVersionByCampaignId: jest.fn(async () => null),
}));

// ── Service boundaries ──
jest.mock('../../services/campaignBlueprintService', () => ({
  getUnifiedCampaignBlueprint: jest.fn(async () => null),
}));
jest.mock('../../services/platformExecutionValidator', () => ({
  // Identity validator/enricher: the REAL mutation-guard asserts in the route verify
  // that identity/intent/progression survive these stages unchanged.
  validateDailyItemAgainstPlatformRules: jest.fn(async (item: any) => ({
    dailyItem: { ...item },
    validation_status: 'valid',
  })),
  enrichDailyItemWithPlatformRequirements: jest.fn(async (item: any) => ({ ...item })),
}));
jest.mock('../../services/campaignExecutionFeedbackService', () => ({
  analyzeValidationResults: jest.fn((items: any[]) => ({ total_items: items.length, invalid: 0 })),
  generatePlanningFeedback: jest.fn(() => ['looks good']),
}));
jest.mock('../../services/platformIntelligenceService', () => ({
  getPlatformRules: jest.fn(async () => ({ content_rules: [{ content_type: 'post' }] })),
}));
jest.mock('../../services/publishingOptimizationService', () => ({
  analyzeExecutionFeedback: jest.fn(() => ({ stable_platforms: [], unstable_platforms: [] })),
  suggestPublishingStrategy: jest.fn(() => ({ reduced_platforms: [], preferred_platforms: [] })),
}));
jest.mock('../../services/campaignWaveService', () => ({
  generatePlatformWaveSchedule: jest.fn(() => new Map()),
}));
jest.mock('../../services/campaignLearningService', () => ({
  getCompanyPerformanceInsights: jest.fn(async () => ({
    company_high_performing_platforms: [],
    company_high_performing_content_types: [],
  })),
}));
jest.mock('../../services/contextCompressionService', () => ({
  getCampaignContext: jest.fn(() => null),
  setCampaignContext: jest.fn(),
  buildCampaignContext: jest.fn((input: any) => ({
    topic: input?.topic ?? 'Campaign',
    target_audience: input?.target_audience ?? 'retail marketers',
  })),
}));
jest.mock('../../services/campaignStrategyMemoryService', () => ({
  getStrategyMemory: jest.fn(async () => null),
}));
jest.mock('../../services/strategyProfileCache', () => ({
  getCachedStrategyProfile: jest.fn(async () => ({ profile: null })),
}));
jest.mock('../../services/plannerActivityCardService', () => ({
  getExecutionCategoryForContentType: jest.fn((ct: string) =>
    ['image', 'carousel'].includes(String(ct).toLowerCase()) ? 'creator_visual' : 'bolt_text'
  ),
  executionCategoryToAiGenerated: jest.fn((cat: string) => cat === 'bolt_text'),
}));
jest.mock('../../services/orchestration/routing', () => ({
  // Mirror of the documented byte-equivalent media-intent list.
  routeRequiresMediaIntent: jest.fn((ct: string) =>
    ['carousel', 'image', 'story', 'banner', 'infographic', 'pdf', 'slider'].includes(String(ct).toLowerCase())
  ),
}));
jest.mock('../../services/creatorTemplateRegistryService', () => ({
  deriveCreatorAssetTypeFromIntent: jest.fn(({ contentType }: any) =>
    contentType === 'carousel' ? 'carousel' : contentType === 'image' ? 'image' : null
  ),
}));
jest.mock('../../../lib/creator-templates', () => ({
  familyForCreatorType: jest.fn(() => null),
}));
jest.mock('../../services/creator/campaignDesignSystemService', () => ({
  loadCampaignTemplatePool: jest.fn(async () => null),
  selectTemplateFromPool: jest.fn(() => null),
}));
jest.mock('../../services/boltRowFailureDiagnostics', () => ({
  recordRowFailureBatch: jest.fn(async () => {}),
}));
jest.mock('../../services/creator/intelligence/applyCreatorBlueprint', () => ({
  applyCreatorBlueprint: jest.fn(() => false),
  isCreatorBlueprintAdapterEnabled: jest.fn(() => false),
}));
jest.mock('../../services/creator/intelligence/planning/applyCreatorPlanningFlow', () => ({
  applyCreatorPlanningFlow: jest.fn(() => false),
}));
jest.mock('../../utils/platformPostingTimes', () => ({
  getPlatformBestTime: jest.fn(async () => '09:00:00'),
  // Deterministic per-platform rotation: nth post → day (nth % 7) + 1.
  pickPlatformDayIndex: jest.fn(async (_platform: string, nth: number) => (nth % 7) + 1),
}));
// Dynamic imports inside the route:
jest.mock('../../services/executionPlannerService', () => ({
  saveWeekPlans: jest.fn(async () => {}),
}));
jest.mock('../../services/orchestration', () => ({
  resolveWeeklyRowsForPersistence: jest.fn(async (_cid: string, rows: unknown[]) => rows),
  reconcileExecution: jest.fn(async () => {}),
  runAuthoritativeGenerationGate: jest.fn(async () => {}),
  evaluateAuthoritativeDaily: jest.fn(async () => {}),
}));
/*
 * CAMPAIGN-RESOURCE-AUTHZ-SEC-001 — the handler now authenticates and
 * authorizes the campaign before generating. This suite characterizes
 * GENERATION, so the caller is stubbed as an authorized member of the fixture
 * campaign's company; the authorization boundary itself is proven separately in
 * campaignResourceAuthzSec001.test.ts against the real chain.
 */
jest.mock('../../services/userContextService', () => ({
  resolveUserContext: jest.fn(async () => ({
    userId: 'user-1', role: 'admin', companyIds: ['co-1'],
    defaultCompanyId: 'co-1', authenticated: true, authError: null,
  })),
}));
jest.mock('../../services/campaignAccessService', () => ({
  requireCampaignAccess: jest.fn(async (_req: unknown, _res: unknown, campaignId: string) => (
    campaignId ? { userId: 'user-1', companyId: 'co-1', campaignId } : null
  )),
}));

import generateWeeklyStructureHandler, {
  generateWeeklyStructure,
} from '../../../pages/api/campaigns/generate-weekly-structure';
import { getUnifiedCampaignBlueprint } from '../../services/campaignBlueprintService';
import { saveWeekPlans } from '../../services/executionPlannerService';
import { BOLT_ERROR_CODES } from '../../../lib/shared/bolt/boltErrorCodes';

const CAMPAIGN = {
  id: 'camp-1',
  start_date: '2026-07-06T00:00:00.000Z', // a Monday
  name: 'Summer Push',
  company_id: 'co-1',
};

/** Synth-path blueprint: no execution_items → the route synthesizes them. */
const SYNTH_BLUEPRINT = {
  weeks: [
    {
      week_number: 1,
      phase_label: 'Launch',
      primary_objective: 'Build awareness',
      topics_to_cover: ['Topic Alpha', 'Topic Beta'],
      platform_allocation: { linkedin: 2, x: 1 },
      content_type_mix: ['post'],
      cta_type: 'Engage',
      weekly_kpi_focus: 'Reach growth',
    },
  ],
};

const intentSlot = (topic: string, idx: number) => ({
  topic,
  global_progression_index: idx,
  intent: {
    objective: 'Build awareness',
    cta_type: 'Engage',
    target_audience: 'retail marketers',
    brief_summary: `${topic}: build awareness`,
  },
});

/** AI-path blueprint: explicit execution_items with deterministic intent slots. */
const AI_BLUEPRINT = {
  weeks: [
    {
      ...SYNTH_BLUEPRINT.weeks[0],
      execution_items: [
        {
          content_type: 'post',
          selected_platforms: ['linkedin'],
          count_per_week: 2,
          topic_slots: [intentSlot('Topic Alpha', 1), intentSlot('Topic Beta', 2)],
        },
      ],
    },
  ],
};

function setDefaultDbResponders(overrides: Partial<typeof dbResponders> = {}) {
  dbResponders = {
    campaigns: (chain) => {
      if (chain.some((c) => c.op === 'neq')) return { data: [], error: null }; // sibling lookup
      if (chain.some((c) => c.op === 'update')) return { data: null, error: null };
      return { data: { ...CAMPAIGN }, error: null };
    },
    campaign_versions: () => ({ data: { version: 2 }, error: null }),
    daily_content_plans: (chain) => {
      if (chain.some((c) => c.op === 'delete')) return { data: null, error: null };
      return { data: [], error: null }; // sibling schedule lookup
    },
    weekly_content_refinements: (chain) => {
      if (chain.some((c) => c.op === 'update')) return { data: null, error: null };
      if (chain.some((c) => c.op === 'lt')) return { data: [], error: null }; // history
      return { data: null, error: null }; // refinement maybeSingle
    },
    ...overrides,
  };
}

/** Rows captured by the saveWeekPlans mock, with content JSON parsed for readability. */
function capturedRows(): any[] {
  return (saveWeekPlans as jest.Mock).mock.calls.flatMap((call) =>
    (call[2] as any[]).map((row) => ({ ...row, content: JSON.parse(row.content) }))
  );
}

beforeEach(() => {
  dbLog.length = 0;
  setDefaultDbResponders();
  (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(
    JSON.parse(JSON.stringify(SYNTH_BLUEPRINT))
  );
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});


// ───────────────────────────────────────────────────────────────────────────
// BOLT-CAP-1 follow-up — AI-provided execution_items with NO user
// format_frequency must pass the capability authority before anything is
// persisted for scheduling. (Harness above copied verbatim from
// generateWeeklyStructureCharacterization.test.ts: boundary mocks only; the
// route module and lib/shared/bolt/* — the authority — are REAL.)
// ───────────────────────────────────────────────────────────────────────────
import { isValidPlatformFormatPair } from '../../../lib/shared/bolt/contentPlatformAssignment';

function aiBlueprint(items: Array<{ content_type: string; selected_platforms: string[]; topics: string[] }>) {
  let idx = 0;
  return {
    weeks: [
      {
        ...SYNTH_BLUEPRINT.weeks[0],
        execution_items: items.map((it) => ({
          content_type: it.content_type,
          selected_platforms: it.selected_platforms,
          count_per_week: it.topics.length,
          topic_slots: it.topics.map((t) => intentSlot(t, (idx += 1))),
        })),
      },
    ],
  };
}

const pairsOf = (rows: any[]) => rows.map((r) => `${r.platform}:${r.content_type}`).sort();

describe('BOLT-CAP-1 — premises (authority on this tree)', () => {
  it('pairs used below', () => {
    expect(isValidPlatformFormatPair('instagram', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('instagram', 'post')).toBe(false);
    expect(isValidPlatformFormatPair('reddit', 'carousel')).toBe(false);
    expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
    expect(isValidPlatformFormatPair('linkedin', 'post')).toBe(true);
    // Supported pairs stay supported under PR #484's D-E2-1 policy too.
    expect(isValidPlatformFormatPair('linkedin', 'image')).toBe(true);
    expect(isValidPlatformFormatPair('x', 'post')).toBe(true);
    expect(isValidPlatformFormatPair('x', 'carousel')).toBe(false);
  });
});

describe('BOLT-CAP-1 — AI execution_items without format_frequency', () => {
  const base = { campaignId: 'camp-1', companyId: 'co-1', week: 1 } as any;

  it('an unsupported AI item is never persisted and is reported in drop_summary', async () => {
    (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(aiBlueprint([
      { content_type: 'carousel', selected_platforms: ['instagram'], topics: ['Carousel One', 'Carousel Two'] },
      { content_type: 'post', selected_platforms: ['linkedin'], topics: ['Post One'] },
    ]));
    const result: any = await generateWeeklyStructure({ ...base, eligible_platforms: ['instagram', 'linkedin'] });
    expect(result.success).toBe(true);
    const rows = capturedRows();
    expect(pairsOf(rows)).toEqual(['linkedin:post']);
    const diag = result.planner_diagnostics;
    expect(diag).toBeTruthy();
    const carouselDrops = diag.drop_events.filter((d: any) => d.content_type === 'carousel' && d.platform === 'instagram');
    expect(carouselDrops).toHaveLength(2);
    expect(carouselDrops.every((d: any) => d.reason === 'no_eligible_platform' && d.stage === 'structure_generation')).toBe(true);
    expect(diag.drop_summary).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'no_eligible_platform', count: 2 }),
    ]));
  });

  it('a multi-platform AI item keeps only the supported platform; the blocked one is reported (never rerouted)', async () => {
    (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(aiBlueprint([
      { content_type: 'carousel', selected_platforms: ['reddit', 'linkedin'], topics: ['Carousel A'] },
    ]));
    const result: any = await generateWeeklyStructure({ ...base, eligible_platforms: ['reddit', 'linkedin'] });
    const rows = capturedRows();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.platform === 'linkedin' && r.content_type === 'carousel')).toBe(true);
    expect(result.planner_diagnostics.drop_events).toEqual(expect.arrayContaining([
      expect.objectContaining({ content_type: 'carousel', platform: 'reddit', reason: 'platform_blocked' }),
    ]));
  });

  it('supported AI items persist unchanged (control)', async () => {
    (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(aiBlueprint([
      { content_type: 'post', selected_platforms: ['x'], topics: ['Post One', 'Post Two'] },
      { content_type: 'image', selected_platforms: ['linkedin'], topics: ['Image One'] },
    ]));
    const result: any = await generateWeeklyStructure({ ...base, eligible_platforms: ['linkedin', 'x'] });
    expect(pairsOf(capturedRows())).toEqual(['linkedin:image', 'x:post', 'x:post']);
    const capDrops = (result.planner_diagnostics?.drop_events ?? []).filter((d: any) => /ai_execution_item/.test(String(d.detail ?? '')));
    expect(capDrops).toHaveLength(0);
  });

  it("tenant isolation: tenant A's linkedin selection does not let tenant B's instagram carousel through", async () => {
    // A: supported pair persists.
    (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(aiBlueprint([
      { content_type: 'carousel', selected_platforms: ['linkedin'], topics: ['A Carousel'] },
    ]));
    await generateWeeklyStructure({ ...base, companyId: 'co-A', eligible_platforms: ['linkedin'] });
    const rowsA = capturedRows();
    expect(pairsOf(rowsA)).toEqual(['linkedin:carousel']);
    (saveWeekPlans as jest.Mock).mockClear();

    // B: only X; its carousel must be dropped (x:carousel unsupported) — A's
    // linkedin is not available to B, and the B-only item is not reassigned to it.
    (getUnifiedCampaignBlueprint as jest.Mock).mockResolvedValue(aiBlueprint([
      { content_type: 'carousel', selected_platforms: ['x'], topics: ['B Carousel'] },
      { content_type: 'post', selected_platforms: ['x'], topics: ['B Post'] },
    ]));
    const resB: any = await generateWeeklyStructure({ ...base, companyId: 'co-B', eligible_platforms: ['x'] });
    expect(pairsOf(capturedRows())).toEqual(['x:post']);
    expect(resB.planner_diagnostics.drop_events).toEqual(expect.arrayContaining([
      expect.objectContaining({ content_type: 'carousel', platform: 'x', reason: 'no_eligible_platform' }),
    ]));
  });
});
