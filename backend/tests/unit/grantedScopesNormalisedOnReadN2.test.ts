/**
 * G N-2 (E-9 follow-up) - social_accounts.granted_scopes is normalised ON READ.
 *
 * E-9 (2faab33a3) fixed the LinkedIn callback for NEW writes: the granted set comes back comma-separated and is now split
 * on commas and/or whitespace. Rows written before E-9 still hold ONE element with several scopes in it
 * (['r_liteprofile w_member_social'] / ['r_liteprofile,w_member_social']), and a value can arrive as a plain string
 * ('a,b c'). Every reader compared scopes with Array.prototype.includes on the stored value as-is (or dropped a string
 * to []), so a granted scope read as missing.
 *
 * NOW: one shared helper (normaliseStoredScopes, oauthScopePersistence.ts, built on the E-9 'comma_or_space' shape) is
 * used by every granted_scopes reader:
 *   - capabilityAggregationService.buildCapabilityAggregate (the social_accounts row -> platform.granted_scopes, the
 *     scope blocker, the revoked-scope roll-up);
 *   - capabilityHealthService.buildCapabilityHealthReport (revoked_scope_warning);
 *   - monitoringEligibilityService.evaluateMonitoringEligibility (scope_insufficient).
 * The last two read a (possibly cached, pre-fix) aggregate, so they normalise too.
 *
 * LinkedIn requires no listening scope (LISTENING_SCOPE_REQUIREMENTS.linkedin = []), so the requirement-driven
 * assertions use X ('tweet.read'); the LinkedIn rows are asserted on the read value itself.
 */
type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};

function builder(name: string) {
  const b: any = {
    select: () => b,
    eq: () => b,
    is: () => b,
    order: () => b,
    then: (res: any, rej: any) => Promise.resolve({ data: tables[name] ?? [], error: null }).then(res, rej),
  };
  return b;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (n: string) => builder(n) }));

import { buildCapabilityAggregate, type CapabilityAggregate, type PlatformAggregate } from '../../services/capabilityAggregationService';
import { buildCapabilityHealthReport } from '../../services/capabilityHealthService';
import { evaluateMonitoringEligibility } from '../../services/monitoringEligibilityService';
import { normaliseStoredScopes } from '../../auth/oauthScopePersistence';

const ORG = 'org-1';
const NOW_ISO = new Date().toISOString();

function seed(platform: string, granted: unknown) {
  tables.social_accounts = [{ id: `sa-${platform}`, platform, is_active: true, granted_scopes: granted, granted_scopes_recorded_at: NOW_ISO, scope_version_hash: 'h' }];
  tables.integration_capabilities = [{
    id: `cap-${platform}`, integration_id: `sa-${platform}`, platform, capability: 'listen', enabled: true, status: 'active',
    granted_at: NOW_ISO, granted_by: 'u', scope_snapshot: null, source: 'oauth', consent_record_id: 'cr-1', metadata: null,
    created_at: NOW_ISO, updated_at: NOW_ISO, organization_id: ORG,
  }];
  tables.consent_records = [];
  tables.listening_sources = [];
}

beforeEach(() => { for (const k of Object.keys(tables)) delete tables[k]; });

describe('normaliseStoredScopes (the one shared reader helper)', () => {
  it.each([
    [['r_liteprofile w_member_social'], ['r_liteprofile', 'w_member_social']],
    [['r_liteprofile,w_member_social'], ['r_liteprofile', 'w_member_social']],
    ['a,b c', ['a', 'b', 'c']],
    [' a ,, b\t', ['a', 'b']],
    [null, []],
    [undefined, []],
    [42, []],
  ])('%j -> %j', (raw, expected) => {
    expect(normaliseStoredScopes(raw)).toEqual(expected);
  });

  it('CONTROL: an already-correct array is unchanged', () => {
    expect(normaliseStoredScopes(['tweet.read', 'users.read'])).toEqual(['tweet.read', 'users.read']);
  });
});

describe('capabilityAggregationService.buildCapabilityAggregate reads the stored row normalised', () => {
  it('a pre-E-9 LinkedIn row [\'r_liteprofile w_member_social\'] is read as two scopes', async () => {
    seed('linkedin', ['r_liteprofile w_member_social']);
    const agg = await buildCapabilityAggregate(ORG);
    const li = agg.platforms.find((p) => p.platform === 'linkedin');
    expect(li).toBeDefined();                                   // scenario exists
    expect(li!.granted_scopes).toEqual(['r_liteprofile', 'w_member_social']);
  });

  it('a string value \'a,b c\' is read as [a, b, c] (not dropped to [])', async () => {
    seed('linkedin', 'a,b c');
    const agg = await buildCapabilityAggregate(ORG);
    expect(agg.platforms.find((p) => p.platform === 'linkedin')!.granted_scopes).toEqual(['a', 'b', 'c']);
  });

  it('an X row [\'tweet.read users.read\'] satisfies the tweet.read requirement (no scope blocker, no revoked-scope warning)', async () => {
    seed('x', ['tweet.read users.read']);
    const agg = await buildCapabilityAggregate(ORG);
    const x = agg.platforms[0];
    expect(x).toBeDefined();
    expect(x.monitoring_blockers.some((b) => b.startsWith('scope_insufficient'))).toBe(false);
    expect(x.readiness_snapshot.scope_sufficiency).toBe('sufficient');
    expect(agg.health.revoked_scope_warnings).toBe(0);
  });

  it('CONTROL (the check fires): an X row without tweet.read IS scope_insufficient + a revoked-scope warning', async () => {
    seed('x', ['users.read']);
    const agg = await buildCapabilityAggregate(ORG);
    expect(agg.platforms[0].monitoring_blockers).toContain('scope_insufficient:tweet.read');
    expect(agg.health.revoked_scope_warnings).toBe(1);
  });

  it('CONTROL: an already-correct array is read unchanged', async () => {
    seed('x', ['tweet.read', 'users.read']);
    const agg = await buildCapabilityAggregate(ORG);
    expect(agg.platforms[0].granted_scopes).toEqual(['tweet.read', 'users.read']);
    expect(agg.platforms[0].monitoring_blockers.some((b) => b.startsWith('scope_insufficient'))).toBe(false);
  });
});

/** An aggregate as a cache built before this fix may still hold it: the stored value copied as-is. */
function cachedAggregate(platform: string, granted: unknown): CapabilityAggregate {
  const p = {
    platform, is_connected: true, granted_scopes: granted as string[], scope_version_hash: 'h', granted_scopes_recorded_at: NOW_ISO,
    capabilities: [{ capability: 'listen', enabled: true, status: 'active', granted_at: NOW_ISO, consent_record_id: 'cr-1', consent_record_age_days: 1 }],
    active_consents: [], state: 'listening_active', source_health: 'healthy', monitoring_ready: true, monitoring_blockers: [],
    readiness_snapshot: { consent_freshness_score: 100, scope_sufficiency: 'sufficient', source_ready: true, orchestration_eligible: true },
  } as unknown as PlatformAggregate;
  return {
    organization_id: ORG, generated_at: NOW_ISO, platforms: [p],
    listening_sources: [{ id: 's1', status: 'active' } as any],
    health: { stale_consents: 0, revoked_scope_warnings: 0, orphan_capabilities: 0, invalid_sources: 0 },
  };
}

const revoked = (agg: CapabilityAggregate) => buildCapabilityHealthReport(agg).findings.filter((f) => f.code === 'revoked_scope_warning');
const scopeBlocker = (agg: CapabilityAggregate) => evaluateMonitoringEligibility(agg, 'x').blockers.filter((b) => b.code === 'scope_insufficient');

describe('capabilityHealthService.buildCapabilityHealthReport reads granted_scopes normalised', () => {
  it('[\'tweet.read users.read\'] -> no revoked_scope_warning', () => {
    expect(revoked(cachedAggregate('x', ['tweet.read users.read']))).toHaveLength(0);
  });
  it('a string is split into scopes, not substring-matched: \'tweet.readonly,users.read\' -> revoked_scope_warning', () => {
    expect(revoked(cachedAggregate('x', 'tweet.readonly,users.read'))).toHaveLength(1);
  });
  it('CONTROL: \'tweet.read,users.read\' (a string) -> no revoked_scope_warning', () => {
    expect(revoked(cachedAggregate('x', 'tweet.read,users.read'))).toHaveLength(0);
  });
  it('CONTROL (the check fires): [\'users.read\'] -> revoked_scope_warning', () => {
    expect(revoked(cachedAggregate('x', ['users.read']))).toHaveLength(1);
  });
  it('CONTROL: an already-correct array -> no warning', () => {
    expect(revoked(cachedAggregate('x', ['tweet.read', 'users.read']))).toHaveLength(0);
  });
});

describe('monitoringEligibilityService.evaluateMonitoringEligibility reads granted_scopes normalised', () => {
  it('[\'tweet.read users.read\'] -> no scope_insufficient', () => {
    expect(scopeBlocker(cachedAggregate('x', ['tweet.read users.read']))).toHaveLength(0);
  });
  it('a string is split into scopes, not substring-matched: \'tweet.readonly,users.read\' -> scope_insufficient', () => {
    expect(scopeBlocker(cachedAggregate('x', 'tweet.readonly,users.read'))).toEqual([{ code: 'scope_insufficient', detail: 'tweet.read' }]);
  });
  it('CONTROL: \'tweet.read,users.read\' (a string) -> no scope_insufficient', () => {
    expect(scopeBlocker(cachedAggregate('x', 'tweet.read,users.read'))).toHaveLength(0);
  });
  it('CONTROL (the check fires): [\'users.read\'] -> scope_insufficient tweet.read', () => {
    expect(scopeBlocker(cachedAggregate('x', ['users.read']))).toEqual([{ code: 'scope_insufficient', detail: 'tweet.read' }]);
  });
  it('CONTROL: an already-correct array -> no blocker', () => {
    expect(scopeBlocker(cachedAggregate('x', ['tweet.read', 'users.read']))).toHaveLength(0);
  });
});
