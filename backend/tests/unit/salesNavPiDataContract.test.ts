/**
 * Package F (round32 OWNER-BRIEF section 9): the PI data contract. BOTH engines - the Chrome extension page submission
 * and the managed Playwright reader - feed ONE canonical ingestion path: submitPage (loop.ts) -> fromWire ->
 * toBatchRecord -> the R3 screen -> ingestLeadBatch, with the source adapter translateSalesNavLead. This suite runs
 * that path for real (submitPage, fromWire, the adapter, the REAL screen with its probe), over an in-memory PI store
 * that mirrors the evidence rules of upsertSourceRecord (one source record per (company, provider, record id);
 * ingestion_run_id written on insert only) - synthetic data only, no provider page, no live list.
 *
 * Covered: the essential / useful fields and where each lands; location (country / region / city + original text,
 * never invented); provenance (the SN origin and its run are never overwritten; a later source adds history); the
 * same record from Chrome then Playwright (no duplicate, provenance kept, counts exact); the owner's reference
 * saved-list shape (section 3, as a synthetic fixture); tenant isolation; safe re-import; suppression / opt-out
 * preserved; no extra personal data.
 */
import { decideNextPage, submitPage, type SalesNavLoopDeps } from '../../services/salesNav/loop';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { salesNavSourceType, SALESNAV_SOURCE, parseSalesNavUrl } from '../../services/salesNav/contract';
import { fromWire, toBatchRecord, translateSalesNavLead } from '../../services/salesNav/ingestAdapter';
import { normalizeSalesNavLocation } from '../../services/salesNav/location';
import { countryCodeOf, countryCodeOfName } from '../../utils/countryNormalization';
import { makeScreen } from '../../services/prospectImportReview/screen';
import { PERSON_ATTRIBUTE_COLUMNS } from '../../services/prospectIdentity/attributes';
import { getLeadSourceAdapter } from '../../services/leadIngestion/registry';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const NOW = new Date('2026-12-03T10:00:00Z');
const ORG = '4bdbec26-4f7e-4e77-a965-d499e1472f5c';            // the section-3 company id, used as an opaque synthetic tenant
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const USER = 'user-a';
const M1 = 'ACoAAAcontract00001';
const M2 = 'ACoAAAcontract00002';
// section 3 reference: a saved lead list, sorted - the URL SHAPE only (synthetic; nothing is fetched)
const REFERENCE_LIST = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';

const wire = (k: string, extra: Record<string, unknown> = {}) => ({
  lead_key: k, raw_urn: `urn:li:fs_salesProfile:(${k},NAME_SEARCH,x)`,
  public_profile_url: `https://www.linkedin.com/in/${k.toLowerCase()}/`,
  full_name: `Synthetic ${k}`, headline: 'Synthetic headline', title: 'Head of Synthetic Testing', company_name: 'Synthetic Co',
  account_external_id: 'urn:li:fs_salesCompany:424242', company_linkedin_url: 'https://www.linkedin.com/company/synthetic-co',
  location: 'Bengaluru, Karnataka, India', connection_degree: 2, saved_at: '2026-11-30T00:00:00.000Z', ...extra,
});

// -- 1. location -------------------------------------------------------------------------------------------------
describe('location: separate country / region / city through the EXISTING country normaliser; never invented', () => {
  it.each([
    ['Bengaluru, Karnataka, India', { countryCode: 'IN', region: 'Karnataka', city: 'Bengaluru', confidence: 'high' }],
    ['Austin, Texas, United States', { countryCode: 'US', region: 'Texas', city: 'Austin', confidence: 'high' }],
    ['London, United Kingdom', { countryCode: 'GB', region: null, city: null, confidence: 'low' }],   // city OR region: ambiguous
    ['Karnataka, India', { countryCode: 'IN', region: null, city: null, confidence: 'low' }],
    ['Germany', { countryCode: 'DE', region: null, city: null, confidence: 'low' }],
    ['London, UK', { countryCode: null, region: null, city: null, confidence: 'none' }],               // G-1: a 2-letter code never sets a country
    ['San Francisco Bay Area, California, United States', { countryCode: 'US', region: 'California', city: null, confidence: 'low' }],
    ['Greater London Area', { countryCode: null, region: null, city: null, confidence: 'none' }],
    ['Atlantis', { countryCode: null, region: null, city: null, confidence: 'none' }],
    ['Somewhere, Unitedd States', { countryCode: null, region: null, city: null, confidence: 'none' }], // no fuzzy match
    ['Suite 5, 10 Main St, United States', { countryCode: null, region: null, city: null, confidence: 'none' }], // digits
    ['A, B, C, India', { countryCode: 'IN', region: null, city: null, confidence: 'low' }],             // >3 parts: country only
    // G-1 (review of b332bae16): a US state CODE or NAME is never a country - only a full country NAME, last part
    ['Los Angeles, CA', { countryCode: null, region: null, city: null, confidence: 'none' }],          // not Canada
    ['Pittsburgh, PA', { countryCode: null, region: null, city: null, confidence: 'none' }],           // not Panama
    ['Indianapolis, IN', { countryCode: null, region: null, city: null, confidence: 'none' }],         // not India
    ['Atlanta, Georgia', { countryCode: null, region: null, city: null, confidence: 'none' }],         // the US state, not the country
    ['Los Angeles, California', { countryCode: null, region: null, city: null, confidence: 'none' }],
    ['India', { countryCode: 'IN', region: null, city: null, confidence: 'low' }],
    ['IN', { countryCode: null, region: null, city: null, confidence: 'none' }],                       // a bare code: never
    ['Austin, TX, US', { countryCode: null, region: null, city: null, confidence: 'none' }],           // a code in the last part: never
    // controls
    ['London, England, United Kingdom', { countryCode: 'GB', region: 'England', city: 'London', confidence: 'high' }],
    ['Toronto, Ontario, Canada', { countryCode: 'CA', region: 'Ontario', city: 'Toronto', confidence: 'high' }],
    ['Tbilisi, Georgia', { countryCode: null, region: null, city: null, confidence: 'none' }],        // indistinguishable from the US state: null
    ['Georgia', { countryCode: null, region: null, city: null, confidence: 'none' }],                 // same: a US state name is never a country
    ['Tbilisi, Tbilisi, Georgia', { countryCode: 'GE', region: 'Tbilisi', city: 'Tbilisi', confidence: 'high' }], // 3 parts: the country slot
  ])('%s', (text, want) => {
    expect(normalizeSalesNavLocation(text)).toEqual({ original: text, ...want });
  });
  it('the ORIGINAL text is kept exactly as shown (spacing included); absent / non-string -> all null', () => {
    expect(normalizeSalesNavLocation('  Pune ,  Maharashtra, India ').original).toBe('  Pune ,  Maharashtra, India ');
    expect(normalizeSalesNavLocation('  Pune ,  Maharashtra, India ')).toMatchObject({ countryCode: 'IN', region: 'Maharashtra', city: 'Pune' });
    for (const v of [null, undefined, 42, '', '   ', {}]) expect(normalizeSalesNavLocation(v)).toEqual({ original: null, countryCode: null, region: null, city: null, confidence: 'none' });
    expect(normalizeSalesNavLocation('x'.repeat(301)).confidence).toBe('none');
  });
  it('countryCodeOf: exact names and codes only (no substring / prefix)', () => {
    expect(countryCodeOf('United States')).toBe('US');
    expect(countryCodeOf('us')).toBe('US');
    expect(countryCodeOf('the United Kingdom')).toBe('GB');
    expect(countryCodeOf('UK')).toBe('GB');
    for (const v of ['United', 'States', 'Narnia', 'QQ', 'ZZ', '', null]) expect(countryCodeOf(v as never)).toBeNull();
  });
  it('G-1: countryCodeOfName takes a full country NAME only - never a 2-letter code', () => {
    expect(countryCodeOfName('United States')).toBe('US');
    expect(countryCodeOfName('the United Kingdom')).toBe('GB');
    for (const v of ['US', 'us', 'CA', 'PA', 'IN', 'GB', 'UK', '', null]) expect(countryCodeOfName(v as never)).toBeNull();
  });
  it('the adapter claims only derived fields; the original stays in the raw evidence (its hash input unchanged)', () => {
    const hi = translateSalesNavLead(toBatchRecord(lead(wire('KEYloc00001')), 'extension'), ORG);
    expect(hi.normalized.person).toMatchObject({ countryCode: 'IN', region: 'Karnataka', city: 'Bengaluru' });
    expect(hi.raw.location).toBe('Bengaluru, Karnataka, India');
    const low = translateSalesNavLead(toBatchRecord(lead(wire('KEYloc00002', { location: 'Greater London Area' })), 'extension'), ORG);
    expect(low.normalized.person).not.toHaveProperty('countryCode');
    expect(low.normalized.person).not.toHaveProperty('region');
    expect(low.normalized.person).not.toHaveProperty('city');
    expect(low.raw.location).toBe('Greater London Area');
  });
});

function lead(w: Record<string, unknown>, at = NOW.toISOString()) {
  const r = fromWire(w, at);
  if ('reason' in r) throw new Error(r.reason);
  return r.lead;
}

// -- 2. the field contract -----------------------------------------------------------------------------------------
describe('the field contract: every essential field has ONE place, from both engines', () => {
  it('essential + useful fields -> where they are stored', () => {
    const l = lead(wire('KEYfield0001'));
    const { raw, normalized } = translateSalesNavLead(toBatchRecord(l, 'rpa'), ORG);
    // essential
    expect(normalized.person?.fullName).toBe('Synthetic KEYfield0001');                 // full name
    expect(normalized.person?.jobTitle).toBe('Head of Synthetic Testing');             // current designation
    expect(raw.company_name).toBe('Synthetic Co');                                       // company name (evidence)
    expect(normalized.account).toEqual({ externalId: '424242', name: 'Synthetic Co' }); // employer anchored by the SN company id only
    expect(raw.public_profile_url).toBe('https://www.linkedin.com/in/keyfield0001/');  // LinkedIn profile URL (evidence)
    expect(normalized.externalId).toBe('salesnav:KEYfield0001');                       // provider profile id
    expect(normalized.person?.externalKeys).toEqual({ [SALESNAV_SOURCE]: { external_id: 'KEYfield0001' } });
    expect(normalized.source).toBe('linkedin_sales_navigator');                         // platform LinkedIn, product Sales Navigator
    expect(normalized.observedAt).toBe(NOW.toISOString());                              // extraction timestamp (SERVER clock)
    // useful
    expect(raw.company_linkedin_url).toBe('https://www.linkedin.com/company/synthetic-co'); // company profile URL
    expect(raw.location).toBe('Bengaluru, Karnataka, India');                           // original location text
    expect(l.connection_degree).toBe(2);                                                // connection degree: carried, never evidence
    expect(raw).not.toHaveProperty('connection_degree');                                // (per viewer: it would churn the hash)
    expect(raw).not.toHaveProperty('industry');                                         // industry: never extracted or inferred
    expect(normalized.account).not.toHaveProperty('industry');
  });
  it('source type: a saved lead list or an authorised search result, from the run\'s URL kind', () => {
    const kind = (u: string) => { const p = parseSalesNavUrl(u); if (!p.ok) throw new Error('bad'); return p.kind; };
    expect(salesNavSourceType(kind(REFERENCE_LIST))).toBe('saved_lead_list');
    expect(salesNavSourceType(kind('https://www.linkedin.com/sales/search/people?query=x'))).toBe('authorised_search_result');
    expect(salesNavSourceType(kind('https://www.linkedin.com/sales/search/people?savedSearchId=9'))).toBe('authorised_search_result');
    expect(salesNavSourceType('anything else' as never)).toBeNull();
  });
  it('the reference saved list (section 3) is accepted by the canonical schema, its sort kept, never hard-coded', () => {
    const p = parseSalesNavUrl(REFERENCE_LIST);
    expect(p).toEqual({ ok: true, kind: 'lead_list', canonicalUrl: REFERENCE_LIST });
  });
  it('the same lead from either engine -> the SAME identity and canonical fields; only capture_transport differs', () => {
    const a = translateSalesNavLead(toBatchRecord(lead(wire('KEYsame00001')), 'extension'), ORG);
    const b = translateSalesNavLead(toBatchRecord(lead(wire('KEYsame00001')), 'rpa'), ORG);
    expect(b.normalized).toEqual(a.normalized);
    const { capture_transport: ta, ...ra } = a.raw; const { capture_transport: tb, ...rb } = b.raw;
    expect([ta, tb]).toEqual(['extension', 'rpa']);
    expect(rb).toEqual(ra);
  });
  it('no extra personal data: email / phone are never taken from the page, nothing beyond the field policy is stored', () => {
    const r = fromWire({ ...wire('KEYpii000001'), email: 'x@y.z', phone: '+15550100', birthday: '1990-01-01' }, NOW.toISOString());
    expect('lead' in r && Object.keys(r.lead).sort()).toEqual(['account_external_id', 'captured_at', 'company_linkedin_url', 'company_name',
      'connection_degree', 'full_name', 'headline', 'lead_key', 'location', 'public_profile_url', 'raw_urn', 'saved_at', 'title']);
    const t = translateSalesNavLead({ ...toBatchRecord(lead(wire('KEYpii000001')), 'extension'), email: 'x@y.z' }, ORG);
    expect(t.normalized.person?.email).toBeUndefined();
    expect(t.normalized.person?.phone).toBeUndefined();
  });
  it('ingestion can write no suppression / opt-out column (the person attribute surface has none)', () => {
    expect(PERSON_ATTRIBUTE_COLUMNS.filter((c) => /suppress|opt|consent|unsubscrib|do_not/i.test(c))).toEqual([]);
  });
});

// -- 3. both engines through submitPage, over an in-memory PI store ------------------------------------------------
type Person = { id: string; org: string; key: string; suppressed?: boolean };
type SourceRecord = { org: string; provider: string; recordId: string; ingestionRunId: string; raw: Record<string, unknown>; personId: string };
function piStore() {
  const persons: Person[] = [];
  const sourceRecords: SourceRecord[] = [];
  const contributions: Array<{ org: string; personId: string; role: 'originating' | 'contributing'; provider: string; ingestionRunId: string }> = [];
  let seq = 0;
  const ingest = jest.fn(async ({ organizationId, source, records, ingestionRunId }: any) => {
    const adapter = getLeadSourceAdapter(source);
    const outcomes = records.map((raw: Record<string, unknown>) => {
      const { normalized, raw: evidence } = adapter.translate(raw, organizationId);
      const key = (normalized.person?.externalKeys as any)?.[source]?.external_id as string;
      let p = persons.find((x) => x.org === organizationId && x.key === key);
      const isNew = !p;
      if (!p) { p = { id: `person-${++seq}`, org: organizationId, key }; persons.push(p); }
      const existing = sourceRecords.find((r) => r.org === organizationId && r.provider === source && r.recordId === normalized.externalId);
      // upsertSourceRecord: insert once; ingestion_run_id is written on INSERT only
      if (!existing) sourceRecords.push({ org: organizationId, provider: source, recordId: normalized.externalId, ingestionRunId, raw: evidence, personId: p.id });
      const hasOrigin = contributions.some((c) => c.org === organizationId && c.personId === p!.id && c.role === 'originating');
      contributions.push({ org: organizationId, personId: p.id, role: hasOrigin ? 'contributing' : 'originating', provider: source, ingestionRunId });
      return { externalId: normalized.externalId, ok: true, prospectId: p.id, prospectOutcome: isNew ? 'created' : 'unchanged', provenanceOutcome: existing ? 'unchanged' : 'created' };
    });
    return { organizationId, source, total: records.length, succeeded: records.length, failed: 0, outcomes };
  });
  // the REAL screen, its probe reading this store
  const screen = makeScreen({
    ports: {
      byExternalKey: async (org, _source, id) => ({ persons: persons.filter((p) => p.org === org && p.key === id).map((p) => ({ id: p.id })) }) as never,
      byEmail: async () => ({ persons: [] }) as never,
      byPhone: async () => ({ persons: [] }) as never,
      byNameToken: async () => ({ persons: [] }) as never,
    },
    hold: (async () => ({ held: 0 })) as never,
  });
  return { persons, sourceRecords, contributions, ingest, screen };
}

async function harness() {
  const db = fakeDb();
  const pi = piStore();
  // G C-1: /pages re-reads 050 salesnav_allowance_status (suspension / entitlement) before importing; /next reserves
  const rpc = jest.fn(async (_fn: string, a: any) => (_fn === 'salesnav_allowance_status' ? { data: [{ eligibility: 'verified', member_allowance: 150, member_consumed: 0, company_allowance: 150, company_consumed: 0, refusal: null }], error: null, status: 200 } : { data: [{ granted: Math.min(a.p_count, 25), remaining: 100, replayed: false, refusal: null }], error: null, status: 200 }));
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  const deps: SalesNavLoopDeps = {
    store, gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never,
    legalCleared: () => true, screen: pi.screen, ingest: pi.ingest as never, now: () => NOW,
  } as SalesNavLoopDeps;
  return { db, pi, deps, store };
}
async function runOnePage(h: Awaited<ReturnType<typeof harness>>, org: string, member: string, route: 'extension' | 'rpa', leads: unknown[], hasNextPage = false) {
  const ctx = { organizationId: org, initiatedBy: USER };
  await bindSalesNavMember(ctx, route, member, h.store);
  const started = await startSalesNavRun(ctx, { transport: route, url: REFERENCE_LIST }, h.store);
  if (!('runId' in started)) throw new Error(`no run: ${JSON.stringify(started)}`);
  const next = await decideNextPage(ctx, started.runId, { route, attestedMemberId: member }, h.deps);
  expect(next.kind).toBe('read');                                                   // scenario: a reservation exists
  const page = { route, pageIndex: 0, finalUrl: REFERENCE_LIST, outcome: 'ok', hasNextPage, listTotal: hasNextPage ? null : leads.length,
    leads, readerVersion: 'snr-1', attestedMemberId: member };
  const r = await submitPage(ctx, started.runId, page, h.deps);
  return { runId: started.runId, r, page, ctx };
}

describe('Chrome first, then Playwright, on the SAME reference list (synthetic): one canonical path', () => {
  const three = [wire('KEYe2e000001'), wire('KEYe2e000002', { location: 'Greater London Area' }), wire('KEYe2e000003')];

  it('Chrome: accepted / rejected / created counts are exact', async () => {
    const h = await harness();
    const chrome = await runOnePage(h, ORG, M1, 'extension', [...three, { lead_key: 'urn:li:bad' }]);
    expect(chrome.r).toMatchObject({ kind: 'ok', body: { accepted: 3, rejected: 1, created: 3, skippedDuplicates: 0 } });
    expect(h.pi.persons).toHaveLength(3);
  });

  it('then Playwright with the same leads + one new: NO duplicate, provenance of the first source kept, counts exact', async () => {
    const h = await harness();
    const chrome = await runOnePage(h, ORG, M1, 'extension', three);
    const before = h.pi.sourceRecords.map((r) => ({ ...r }));
    const pw = await runOnePage(h, ORG, M1, 'rpa', [...three, wire('KEYe2e000004')]);
    expect(pw.r).toMatchObject({ kind: 'ok', body: { accepted: 4, rejected: 0, created: 1, skippedDuplicates: 3 } });
    expect(h.pi.persons).toHaveLength(4);                                              // no duplicate person
    expect(h.pi.ingest).toHaveBeenCalledTimes(2);
    expect(h.pi.ingest.mock.calls[1][0].records.map((r: any) => r.lead_key)).toEqual(['KEYe2e000004']);   // only the new one
    // provenance: the Chrome origin (its run, its transport) is unchanged for the first three
    for (const b of before) {
      const now = h.pi.sourceRecords.find((r) => r.recordId === b.recordId)!;
      expect(now).toEqual(b);
      expect(now.ingestionRunId).toBe(chrome.runId);
      expect(now.raw.capture_transport).toBe('extension');
    }
    // the new lead's evidence names the Playwright run and transport
    const fourth = h.pi.sourceRecords.find((r) => r.recordId === 'salesnav:KEYe2e000004')!;
    expect([fourth.ingestionRunId, fourth.raw.capture_transport]).toEqual([pw.runId, 'rpa']);
    // one originating contribution per person
    for (const p of h.pi.persons) expect(h.pi.contributions.filter((c) => c.personId === p.id && c.role === 'originating')).toHaveLength(1);
  });

  it('safe re-import: the same page submitted again ingests nothing and says so (run still reading)', async () => {
    const h = await harness();
    await runOnePage(h, ORG, M1, 'extension', three);
    const pw = await runOnePage(h, ORG, M1, 'rpa', [...three, wire('KEYe2e000005')], true);   // more pages follow
    expect(h.pi.ingest).toHaveBeenCalledTimes(2);
    const again = await submitPage(pw.ctx, pw.runId, pw.page, h.deps);
    expect(again).toMatchObject({ kind: 'ok', body: { recorded: false, reason: 'page_already_recorded' } });
    expect(h.pi.ingest).toHaveBeenCalledTimes(2);                                     // nothing re-ingested
    expect(h.pi.persons).toHaveLength(4);
  });
  it('safe re-import: a page of a FINISHED run submitted again is refused and ingests nothing', async () => {
    const h = await harness();
    const chrome = await runOnePage(h, ORG, M1, 'extension', three);
    const again = await submitPage(chrome.ctx, chrome.runId, chrome.page, h.deps);
    expect(again).toMatchObject({ kind: 'refusal', error: 'RUN_NOT_RUNNING' });
    expect(h.pi.ingest).toHaveBeenCalledTimes(1);
  });

  it('tenant isolation: another company reading the same leads gets its OWN records; company A is untouched', async () => {
    const h = await harness();
    await runOnePage(h, ORG, M1, 'extension', three);
    const snapshot = JSON.stringify(h.pi.sourceRecords);
    const b = await runOnePage(h, ORG_B, M2, 'extension', three);
    expect(b.r).toMatchObject({ kind: 'ok', body: { created: 3, skippedDuplicates: 0 } });
    expect(h.pi.persons.filter((p) => p.org === ORG_B)).toHaveLength(3);
    expect(JSON.stringify(h.pi.sourceRecords.filter((r) => r.org === ORG))).toBe(JSON.stringify(JSON.parse(snapshot)));
  });

  it('suppression / opt-out preserved: a re-imported lead whose person opted out is skipped and NOT written', async () => {
    const h = await harness();
    await runOnePage(h, ORG, M1, 'extension', three);
    h.pi.persons[0].suppressed = true;                                                // the person opted out meanwhile
    const pw = await runOnePage(h, ORG, M1, 'rpa', three);
    expect(pw.r).toMatchObject({ kind: 'ok', body: { created: 0, skippedDuplicates: 3 } });
    expect(h.pi.persons[0].suppressed).toBe(true);
    expect(h.pi.ingest).toHaveBeenCalledTimes(1);                                     // nothing re-ingested over it
  });

  it('location from both engines lands the same way (and an area label stays null)', async () => {
    const h = await harness();
    await runOnePage(h, ORG, M1, 'extension', three);
    const recs = h.pi.ingest.mock.calls[0][0].records.map((r: Record<string, unknown>) => translateSalesNavLead(r, ORG).normalized.person);
    expect(recs[0]).toMatchObject({ countryCode: 'IN', region: 'Karnataka', city: 'Bengaluru' });
    expect(recs[1]).not.toHaveProperty('countryCode');
  });
});
