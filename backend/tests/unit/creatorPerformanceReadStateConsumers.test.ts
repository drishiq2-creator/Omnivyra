/**
 * CT G NO on HP-4 593d83d17..2c561a5e7 (2026-12-10), F3: the consumers of the design-performance read ignored
 * `readState`. An UNREADABLE read (readState 'unreadable', assetCount 0, templates []) became:
 *  - creator observability: "measured assets: 0" -> "No measured performance yet" / "No analytics rows yet" and a
 *    "No measured performance" integrity finding on every collection;
 *  - design evolution: an analysis built on all-empty rollups, presented as if performance had been read.
 * An unreadable read is UNKNOWN: observability says so (no zero count, no missing-performance findings) and evolution
 * flags it. CONTROL: a readable empty result keeps the existing "no measured performance" behaviour.
 */
type Perf = { readState: 'ok' | 'unreadable'; assetCount: number; templates: unknown[]; collections: unknown[]; campaignDesign: null; weakFamilies: string[]; recommendations: string[] };
const READABLE_EMPTY: Perf = { readState: 'ok', assetCount: 0, templates: [], collections: [], campaignDesign: null, weakFamilies: [], recommendations: ['No measured performance yet.'] };
const UNREADABLE: Perf = { readState: 'unreadable', assetCount: 0, templates: [], collections: [], campaignDesign: null, weakFamilies: [], recommendations: ['Performance could not be read right now.'] };
let mockPerf: Perf | 'throw' = READABLE_EMPTY;

jest.mock('../../services/creator/designPerformanceService', () => {
  const answer = async () => { if (mockPerf === 'throw') throw new Error('boom'); return mockPerf; };
  return { getCompanyDesignPerformance: answer, getCampaignDesignPerformance: answer };
});

const COLLECTION = {
  id: 'col-1', name: 'C', description: '', category: 'x', brandStyle: '', ownerUserId: 'u', scope: 'company', version: 1, status: 'active',
  templateIds: ['tpl-1'], preview: { coverTemplateId: null, coverUrl: null },
};
jest.mock('../../services/creator/collectionService', () => ({
  listCollections: async () => [COLLECTION],
  getCollection: async () => COLLECTION,
  getCollectionCompanyId: async () => 'co-1',
  buildResolver: async () => () => null,
  removeTemplateFromCollection: jest.fn(),
  replaceTemplateInCollection: jest.fn(),
}));
jest.mock('../../services/creator/userTemplateService', () => ({ listUserTemplates: async () => [] }));
jest.mock('../../services/creator/campaignDesignSystemService', () => ({
  getCampaignDesignSystem: async () => ({ campaignId: 'camp-1', collectionId: 'col-1', requiredFamilies: [] }),
}));
jest.mock('../../services/creatorRenderDurableQueue', () => ({ isDurableCreatorRenderQueueConfigured: () => true }));
jest.mock('../../db/supabaseClient', () => {
  const b: Record<string, unknown> = {};
  Object.assign(b, { select: () => b, eq: () => b, then: (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, status: 200 }).then(res) });
  return { supabase: { from: () => b } };
});

import { getCreatorObservabilityReport } from '../../services/creator/creatorObservabilityService';
import { analyzeCampaignEvolution, analyzeCollectionEvolution } from '../../services/creator/designEvolutionService';

const section = (r: { sections: Array<{ section: string; status: string; reasons: string[]; metrics?: Record<string, number> }> }, name: string) => {
  const s = r.sections.find((x) => x.section === name);
  if (!s) throw new Error(`no section ${name}`); // the section must EXIST before its content is judged
  return s;
};

describe('creator observability: an unreadable performance read is unknown, never "0 measured"', () => {
  it.each([
    ['readState unreadable', UNREADABLE],
    ['the read throws', 'throw' as const],
  ])('%s: Performance + Analytics say "could not be read", no zero count, no missing-performance finding', async (_l, perf) => {
    mockPerf = perf;
    const r = await getCreatorObservabilityReport('co-1');
    for (const name of ['Performance Intelligence', 'Analytics']) {
      const s = section(r, name);
      expect(s.status).toBe('WARNING');
      expect(s.reasons.join(' ')).toMatch(/could not be read/i);
      expect(s.reasons.join(' ')).not.toMatch(/No measured performance yet|No analytics rows yet/i);
      expect(s.metrics ?? {}).not.toHaveProperty('measuredAssets');
      expect(s.metrics ?? {}).not.toHaveProperty('assetsWithData');
    }
    expect(r.integrity.filter((f) => f.type === 'missing_performance')).toEqual([]);
  });

  it('CONTROL: a readable empty result keeps "No measured performance yet" and the missing-performance finding', async () => {
    mockPerf = READABLE_EMPTY;
    const r = await getCreatorObservabilityReport('co-1');
    expect(section(r, 'Performance Intelligence').reasons).toEqual(['No measured performance yet.']);
    expect(section(r, 'Performance Intelligence').metrics).toEqual({ measuredAssets: 0 });
    expect(r.integrity.filter((f) => f.type === 'missing_performance').map((f) => f.objectId)).toEqual(['col-1']);
  });
});

describe('design evolution: an unreadable performance read is flagged, never analysed as "no performance"', () => {
  it.each([
    ['campaign', () => analyzeCampaignEvolution('camp-1')],
    ['collection (company-wide)', () => analyzeCollectionEvolution('col-1', 'co-1')],
  ])('%s: performanceReadState "unreadable" and a "could not be read" weakness first', async (_l, run) => {
    mockPerf = UNREADABLE;
    const a = await run();
    expect(a).not.toBeNull();
    expect((a as { performanceReadState?: string }).performanceReadState).toBe('unreadable');
    expect(a!.weaknesses[0]).toMatch(/Performance could not be read right now/);
  });

  it('CONTROL: a readable result is "ok" with no could-not-be-read weakness', async () => {
    mockPerf = READABLE_EMPTY;
    const a = await analyzeCampaignEvolution('camp-1');
    expect((a as { performanceReadState?: string }).performanceReadState).toBe('ok');
    expect(a!.weaknesses.join(' ')).not.toMatch(/could not be read/i);
  });
});
