/**
 * CSV import GENERAL AVAILABILITY (owner brief 2026-12-07 §2, Agent B) - the platform mode, the subscription
 * entitlement, the tri-state flag reader and the GA gate order.
 *
 * REAL: prospectImportEntitlement.ts, featureFlagService (all three readers), prospectImportGate.ts, the orchestrator's
 * kill switch and lead-ingestion gate. DOUBLED: only the database (an in-memory PostgREST-like store answering
 * { data, error, status }). Every refusal has an accepted control in the same suite.
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const db = new CsvGaFakeDb();
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => db.table(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => db.table(t) } }));

import {
  isProspectImportDefaultIncluded,
  resolveProspectImportEntitlement,
  resolveProspectImportPlatformMode,
} from '../../services/leadIngestion/prospectImportEntitlement';
import { evaluateFeatureFlagTriState } from '../../services/featureFlagService';
import {
  isProspectImportGateEvaluationFailure,
  prospectImportClosedMessage,
  resolveProspectImportAvailability,
  resolveProspectImportGate,
  PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE,
  PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE,
  PROSPECT_IMPORT_RESTRICTED_MESSAGE,
  PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE,
} from '../../services/leadIngestion/prospectImportGate';

const ORG = '00000000-0000-4000-8000-00000000a001';
const PLAN_GROWTH = '00000000-0000-4000-8000-00000000b001';
const PLAN_BASIC = '00000000-0000-4000-8000-00000000b002';

const ENV_KEYS = ['ENABLE_LEAD_INGESTION', 'PI_LDB_SCHEMA_READY', 'PROSPECT_IMPORT_AVAILABILITY', 'PROSPECT_IMPORT_DEFAULT_ENTITLEMENT'];
let saved: Record<string, string | undefined> = {};

const flag = (flagKey: string, enabled: boolean, over: Record<string, unknown> = {}) =>
  db.rows('feature_flags').push({ id: `${flagKey}-row`, organization_id: ORG, flag_key: flagKey, enabled, rollout_cohort: null, rollout_percent: null, ...over });
const assignPlan = (planId: string) => db.rows('organization_plan_assignments').push({ organization_id: ORG, plan_id: planId });
const planValue = (planId: string, value: unknown) => db.rows('plan_limits').push({ plan_id: planId, resource_key: 'prospect_import', limit_value: value });
const override = (value: unknown) => db.rows('organization_plan_overrides').push({ organization_id: ORG, resource_key: 'prospect_import', monthly_limit: value });

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  delete process.env.PROSPECT_IMPORT_AVAILABILITY;
  delete process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT;
  db.tables = {
    pricing_plans: [
      { id: PLAN_GROWTH, plan_key: 'growth' },
      { id: PLAN_BASIC, plan_key: 'basic' },
    ],
  };
  db.failTable = null;
  db.blankTable = null;
  db.reads = [];
  db.writes = [];
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('platform availability - PROSPECT_IMPORT_AVAILABILITY', () => {
  it.each([
    [undefined, 'pilot', false], ['', 'pilot', false], ['pilot', 'pilot', false], ['general', 'general', false],
    [' GENERAL ', 'general', false], ['off', 'off', false], ['OFF', 'off', false],
    ['genral', 'pilot', true], ['true', 'pilot', true], ['on', 'pilot', true],
  ])('%p -> %s (unrecognised %p): a typo never opens more than today', (raw, mode, unrecognised) => {
    expect(resolveProspectImportPlatformMode(raw as string | undefined)).toEqual({ mode, unrecognised });
  });

  it.each([
    ['included', true], [' Included ', true], [undefined, false], ['', false], ['true', false], ['yes', false], ['include', false], ['1', false],
  ])('default entitlement %p -> included %p (only the exact word includes)', (raw, expected) => {
    expect(isProspectImportDefaultIncluded(raw as string | undefined)).toBe(expected);
  });
});

describe('subscription entitlement - the existing plan model (override > plan > platform default)', () => {
  const ent = (defaultIncluded = false) => resolveProspectImportEntitlement(ORG, { defaultIncluded });

  it('no plan assignment -> the platform default, excluded unless the owner chose included', async () => {
    expect(await ent(false)).toEqual({ ok: true, entitled: false, reason: 'no_plan_default_excluded' });
    expect(await ent(true)).toEqual({ ok: true, entitled: true, reason: 'no_plan_default_included' });
  });

  it.each([
    [1, true, 'plan_included:growth'], [null, true, 'plan_included:growth'], [5, true, 'plan_included:growth'],
    ['1', true, 'plan_included:growth'], [0, false, 'plan_excluded:growth'], ['0', false, 'plan_excluded:growth'],
  ])('plan value %p -> entitled %p (a NEW tenant on this plan needs no per-company activation)', async (value, entitled, reason) => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, value);
    // the platform default never overrides what the plan says, in either direction
    expect(await ent(false)).toEqual({ ok: true, entitled, reason });
    expect(await ent(true)).toEqual({ ok: true, entitled, reason });
  });

  it('a plan that is silent about prospect_import -> the platform default (both directions)', async () => {
    assignPlan(PLAN_GROWTH);
    expect(await ent(false)).toEqual({ ok: true, entitled: false, reason: 'plan_silent:growth_default_excluded' });
    expect(await ent(true)).toEqual({ ok: true, entitled: true, reason: 'plan_silent:growth_default_included' });
  });

  it('a tenant override wins over the plan: 0 excludes an entitled plan, 1 includes an excluded plan, null falls through', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    override(0);
    expect(await ent(true)).toEqual({ ok: true, entitled: false, reason: 'override_excluded' });
    db.tables.organization_plan_overrides = [];
    db.tables.plan_limits = [];
    planValue(PLAN_GROWTH, 0);
    override(1);
    expect(await ent(false)).toEqual({ ok: true, entitled: true, reason: 'override_included' });
    db.tables.organization_plan_overrides = [];
    override(null);
    expect(await ent(true)).toEqual({ ok: true, entitled: false, reason: 'plan_excluded:growth' });
  });

  it('another tenant\'s plan or override never decides this tenant', async () => {
    db.rows('organization_plan_assignments').push({ organization_id: 'other-org', plan_id: PLAN_GROWTH });
    db.rows('organization_plan_overrides').push({ organization_id: 'other-org', resource_key: 'prospect_import', monthly_limit: 1 });
    planValue(PLAN_GROWTH, 1);
    expect(await ent(false)).toEqual({ ok: true, entitled: false, reason: 'no_plan_default_excluded' });
  });

  it.each([
    ['organization_plan_overrides', 'overrides_unreadable'],
    ['organization_plan_assignments', 'assignment_unreadable'],
    ['pricing_plans', 'plan_unreadable'],
    ['plan_limits', 'limits_unreadable'],
  ])('%s unreadable (error) -> { ok: false, %s }, never an answer', async (table, reason) => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    expect(await ent(true)).toMatchObject({ ok: true, entitled: true });   // CONTROL: readable -> answered
    db.failTable = table;
    expect(await ent(true)).toEqual({ ok: false, reason });
    db.failTable = null;
    db.blankTable = table;                                                 // postgrest-js blank 404 -> status 204
    expect(await ent(true)).toEqual({ ok: false, reason });
  });

  it.each([['abc'], [-1], [{}], [true]])('a garbled stored value %p is unreadable, not a decision', async (value) => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, value);
    expect(await ent(true)).toEqual({ ok: false, reason: 'limits_unreadable' });
    db.tables.plan_limits = [];
    override(value);
    expect(await ent(true)).toEqual({ ok: false, reason: 'overrides_unreadable' });
  });

  it('an assignment naming a plan that does not exist is plan_unreadable (an inconsistent store, not "no plan")', async () => {
    assignPlan('00000000-0000-4000-8000-00000000beef');
    expect(await ent(true)).toEqual({ ok: false, reason: 'plan_unreadable' });
  });

  it('two assignment rows for one org (the UNIQUE broken) -> unreadable, not a guess', async () => {
    db.rows('organization_plan_assignments').push({ organization_id: ORG, plan_id: PLAN_GROWTH }, { organization_id: ORG, plan_id: PLAN_BASIC });
    expect(await ent(true)).toEqual({ ok: false, reason: 'assignment_unreadable' });
  });

  it('a thrown read is { ok: false, threw }', async () => {
    const r = await resolveProspectImportEntitlement(ORG, { from: () => { throw new Error('socket'); } });
    expect(r).toEqual({ ok: false, reason: 'threw' });
  });

  it('READS ONLY: resolving never writes a row anywhere (pricing hold: access, not billing)', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    db.writes = [];
    expect(await ent(true)).toMatchObject({ ok: true, entitled: true });
    expect(db.writes).toEqual([]);
    expect(new Set(db.reads.map((r) => r.table))).toEqual(new Set(['organization_plan_overrides', 'organization_plan_assignments', 'pricing_plans', 'plan_limits']));
  });
});

describe('evaluateFeatureFlagTriState - "absent" is proven, never inferred', () => {
  const tri = (flagKey = 'prospect_import') => evaluateFeatureFlagTriState({ organizationId: ORG, flagKey, cohortKey: null });

  it('no row -> absent (a 200 with an empty list)', async () => {
    expect(await tri()).toEqual({ state: 'absent' });
  });
  it('enabled row -> present enabled; disabled row -> present NOT enabled (flag_disabled)', async () => {
    flag('prospect_import', true);
    expect(await tri()).toEqual({ state: 'present', enabled: true, reason: 'flag_enabled_full_rollout' });
    db.tables.feature_flags = [];
    flag('prospect_import', false);
    expect(await tri()).toEqual({ state: 'present', enabled: false, reason: 'flag_disabled' });
  });
  it('an enabled row with a partial percent and no cohort key -> present, NOT enabled (a restriction, not absence)', async () => {
    flag('prospect_import', true, { rollout_percent: 50 });
    expect(await tri()).toEqual({ state: 'present', enabled: false, reason: 'cohort_key_required_for_percent_rollout' });
  });
  it('another tenant\'s row or another key is absent for this tenant', async () => {
    db.rows('feature_flags').push({ organization_id: 'other-org', flag_key: 'prospect_import', enabled: false });
    flag('lead_ingestion', false);
    expect(await tri()).toEqual({ state: 'absent' });
  });
  it('a read error THROWS feature_flag_read_failed (control: readable answers)', async () => {
    db.failTable = 'feature_flags';
    await expect(tri()).rejects.toThrow(/^feature_flag_read_failed:boom$/);
  });
  it('a blank 404 (status 204, error null) THROWS - it is never read as "absent"', async () => {
    db.blankTable = 'feature_flags';
    await expect(tri()).rejects.toThrow(/^feature_flag_read_failed:unexpected_answer_204$/);
  });
  it('two rows for (org, key) THROW duplicate_rows', async () => {
    flag('prospect_import', true);
    flag('prospect_import', false, { id: 'second' });
    await expect(tri()).rejects.toThrow(/duplicate_rows/);
  });
});

describe('the GA gate (PROSPECT_IMPORT_AVAILABILITY=general) - order and fail-closed rules', () => {
  beforeEach(() => { process.env.PROSPECT_IMPORT_AVAILABILITY = 'general'; });
  const gate = (o: string | null = ORG) => resolveProspectImportGate(o);

  it('NEW eligible tenant: no flag rows at all, plan includes import -> ALLOWED with no per-company activation', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    expect(await gate()).toEqual({ allowed: true, reason: 'entitlement:plan_included:growth' });
    expect(db.rows('feature_flags')).toEqual([]);   // nothing was activated for it
  });

  it('unentitled tenant: plan excludes import -> not_entitled, its own honest message', async () => {
    assignPlan(PLAN_BASIC);
    planValue(PLAN_BASIC, 0);
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';   // the default never overrides an explicit plan 0
    const g = await gate();
    expect(g).toEqual({ allowed: false, reason: 'not_entitled:plan_excluded:basic' });
    expect(prospectImportClosedMessage(g.reason)).toBe(PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE);
    expect(isProspectImportGateEvaluationFailure(g.reason)).toBe(false);
  });

  it('SUSPENDED tenant: an explicit disabled prospect_import row wins over an entitled plan and an included default', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    flag('prospect_import', false);
    const g = await gate();
    expect(g).toEqual({ allowed: false, reason: 'tenant_restricted:flag_disabled' });
    expect(prospectImportClosedMessage(g.reason)).toBe(PROSPECT_IMPORT_RESTRICTED_MESSAGE);
    // CONTROL: the same tenant without the restriction row is allowed
    db.tables.feature_flags = [];
    expect((await gate()).allowed).toBe(true);
  });

  it('an explicit lead_ingestion restriction is never overridden (even with an explicit prospect_import grant)', async () => {
    flag('lead_ingestion', false);
    flag('prospect_import', true);
    expect(await gate()).toEqual({ allowed: false, reason: 'ingestion:tenant_flag:flag_disabled' });
    db.tables.feature_flags = [];
    flag('lead_ingestion', true);
    flag('prospect_import', true);
    expect(await gate()).toEqual({ allowed: true, reason: 'tenant_grant:flag_enabled_full_rollout' });  // CONTROL
  });

  it('an explicit prospect_import GRANT (a pilot tenant\'s existing row) keeps access with no plan at all', async () => {
    flag('lead_ingestion', true);
    flag('prospect_import', true);
    expect(await gate()).toEqual({ allowed: true, reason: 'tenant_grant:flag_enabled_full_rollout' });
  });

  it('no plan, no rows: the platform default decides (excluded unless the owner set included)', async () => {
    expect(await gate()).toEqual({ allowed: false, reason: 'not_entitled:no_plan_default_excluded' });
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    expect(await gate()).toEqual({ allowed: true, reason: 'entitlement:no_plan_default_included' });
  });

  it('the global kill switch closes it FIRST, with no read at all', async () => {
    delete process.env.ENABLE_LEAD_INGESTION;
    flag('prospect_import', true);
    expect(await gate()).toEqual({ allowed: false, reason: 'ingestion:global_kill_switch_off' });
    expect(db.reads).toEqual([]);
  });

  it('no tenant -> ingestion:organization_required', async () => {
    expect(await gate(null)).toEqual({ allowed: false, reason: 'ingestion:organization_required' });
    expect(await gate('  ')).toEqual({ allowed: false, reason: 'ingestion:organization_required' });
  });

  it('the PI-LDB schema switch still closes it (and requireSchemaReady:false skips ONLY that step)', async () => {
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    delete process.env.PI_LDB_SCHEMA_READY;
    expect(await gate()).toEqual({ allowed: false, reason: 'schema_not_ready' });
    expect((await resolveProspectImportGate(ORG, { requireSchemaReady: false })).allowed).toBe(true);
    flag('prospect_import', false);
    expect(await resolveProspectImportGate(ORG, { requireSchemaReady: false })).toEqual({ allowed: false, reason: 'tenant_restricted:flag_disabled' });
  });

  it('an unreadable restriction row NEVER opens a suspended tenant: error and blank 404 are flag_evaluation_failed', async () => {
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    flag('prospect_import', false);
    db.failTable = 'feature_flags';
    let g = await gate();
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/^ingestion:flag_evaluation_failed:feature_flag_read_failed/);
    expect(isProspectImportGateEvaluationFailure(g.reason)).toBe(true);
    db.failTable = null;
    db.blankTable = 'feature_flags';
    g = await gate();
    expect(g.allowed).toBe(false);
    expect(isProspectImportGateEvaluationFailure(g.reason)).toBe(true);
    expect(prospectImportClosedMessage(g.reason)).toBe(PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE);
  });

  it('an unreadable entitlement -> entitlement_unavailable (closed; the status answers 503, never "not entitled")', async () => {
    db.failTable = 'organization_plan_assignments';
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    const g = await gate();
    expect(g).toEqual({ allowed: false, reason: 'entitlement_unavailable:assignment_unreadable' });
    expect(isProspectImportGateEvaluationFailure(g.reason)).toBe(true);
    expect(prospectImportClosedMessage(g.reason)).toBe(PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE);
  });

  it('a malformed tri-state answer or a throwing entitlement fails closed', async () => {
    expect(await resolveProspectImportGate(ORG, { evaluateTriState: (async () => ({ state: 'weird' })) as never }))
      .toEqual({ allowed: false, reason: 'ingestion:flag_evaluation_failed:malformed_answer' });
    expect(await resolveProspectImportGate(ORG, { entitlement: async () => { throw new Error('x'); } }))
      .toEqual({ allowed: false, reason: 'entitlement_unavailable:threw' });
    expect(await resolveProspectImportGate(ORG, { entitlement: (async () => ({ ok: true, entitled: 'yes', reason: 'r' })) as never }))
      .toEqual({ allowed: false, reason: 'not_entitled:r' });
  });

  // CSV GA G1 item (4): PRECEDENCE PIN - an explicit ENABLED prospect_import row (the Super Admin's per-tenant
  // grant) beats a plan OVERRIDE of 0. Tenant grant is decided first; the plan model is consulted only when the
  // tenant has no row. Documented in prospectImportGate.ts / prospectImportEntitlement.ts headers.
  it('an explicit ENABLED prospect_import row (tenant grant) beats a plan override of 0', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    override(0);
    // The scenario exists: the subscription layer ALONE says "not entitled" (the override of 0 wins over the plan)...
    expect(await resolveProspectImportEntitlement(ORG)).toEqual({ ok: true, entitled: false, reason: 'override_excluded' });
    // ...and without a tenant row the gate refuses on it (control).
    expect(await gate()).toEqual({ allowed: false, reason: 'not_entitled:override_excluded' });
    flag('prospect_import', true);
    expect(await gate()).toEqual({ allowed: true, reason: 'tenant_grant:flag_enabled_full_rollout' });
    // The grant is decided BEFORE the entitlement: the plan tables are not even read once the row is present.
    db.reads = [];
    await gate();
    expect(db.reads.map((r) => r.table)).not.toContain('organization_plan_overrides');
  });

  it('the availability status answers the SAME decision as the write gate in general mode', async () => {
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    expect(await resolveProspectImportAvailability(ORG)).toEqual(await gate());
    flag('prospect_import', false);
    expect(await resolveProspectImportAvailability(ORG)).toEqual({ allowed: false, reason: 'tenant_restricted:flag_disabled' });
  });
});

describe('platform OFF and PILOT (the default) - GA is opt-in, and pilot is today\'s gate unchanged', () => {
  it('off: every tenant closed, even an explicit grant, with no read; honest platform message', async () => {
    process.env.PROSPECT_IMPORT_AVAILABILITY = 'off';
    flag('lead_ingestion', true);
    flag('prospect_import', true);
    const g = await resolveProspectImportGate(ORG);
    expect(g).toEqual({ allowed: false, reason: 'platform:off' });
    expect(prospectImportClosedMessage(g.reason)).toBe(PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE);
    expect(db.reads).toEqual([]);
  });

  it.each([[undefined], ['pilot'], ['genral']])('mode %p: an entitled tenant WITHOUT its own row stays closed (today)', async (mode) => {
    if (mode === undefined) delete process.env.PROSPECT_IMPORT_AVAILABILITY; else process.env.PROSPECT_IMPORT_AVAILABILITY = mode;
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    assignPlan(PLAN_GROWTH);
    planValue(PLAN_GROWTH, 1);
    flag('lead_ingestion', true);
    expect(await resolveProspectImportGate(ORG)).toEqual({ allowed: false, reason: 'tenant_flag:no_flag_row' });
    // pilot never reads the plan model
    expect(db.reads.some((r) => r.table === 'plan_limits' || r.table === 'organization_plan_assignments')).toBe(false);
    // CONTROL: with its own enabled row it is open, exactly as today
    flag('prospect_import', true);
    expect(await resolveProspectImportGate(ORG)).toEqual({ allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout' });
  });
});
