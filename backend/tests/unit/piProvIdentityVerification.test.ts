/**
 * Workstream B — no person from a bare social handle (owner decision 2, 2026-10-30).
 *
 *   - the shared verification rule (bridge/verifiedIdentity.ts)
 *   - the Lead Intelligence adoption identity port (leadIntelligencePorts.ts)
 *   - the bridge with its REAL production deps over a PostgREST double:
 *     no unified_persons / identity_claims write, prospect without a person,
 *     evidence preserved
 *   - later verification links the person to the EXISTING prospect (acceptance #4)
 *   - cross-tenant isolation of the same handle
 */
import { makeWorld, makeFakeDb, feedItem, listeningSignal, seedHandleProspect, ORG_A, ORG_B, type DbOp } from './piProvBridge.helpers';
// REVIEW FOR ALL SOURCES (owner 2026-12-09): the community feed never CREATES a prospect any more; identity
// verification is exercised against an EXISTING handle-anchored prospect (seedHandleProspect).

const mockDbRef: { current: ReturnType<typeof makeFakeDb> | null } = { current: null };
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => mockDbRef.current!.table(t),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: (t: string) => mockDbRef.current!.table(t), rpc: jest.fn() },
}));
jest.mock('../../services/identityResolutionService', () => {
  const actual = jest.requireActual('../../services/identityResolutionService');
  return { ...actual, resolveUnifiedPerson: jest.fn(async () => ({ unifiedPersonId: 'up-email', matchedBy: 'email', created: false })) };
});

import { resolveUnifiedPerson } from '../../services/identityResolutionService';
import {
  resolveVerifiedSocialPerson,
  socialHandlePairs,
  hasSocialIdentifier,
  hasContactEvidence,
  normalizedSocialIdentity,
} from '../../services/prospectProvenance/bridge/verifiedIdentity';
import { createUnifiedPersonIdentityPort, createInMemorySink, VERIFIED_SOCIAL_MATCH } from '../../services/leadIntelligence/leadIntelligencePorts';
import { createLeadIntelligenceIngestor } from '../../services/leadIntelligence/leadIntelligenceFacade';
import { adoptLeadAsync } from '../../services/leadIntelligence/leadIntelligenceRuntime';
import { bridgeCommunityFeedItem, withCommunityAuthorIdentity, resetBridgeCounters } from '../../services/prospectProvenance/communityBridge';
import { defaultBridgeDeps } from '../../services/prospectProvenance/bridge/defaultDeps';

const resolvePersonMock = resolveUnifiedPerson as jest.Mock;
const PERSON_TABLES = ['unified_persons', 'identity_claims'];
const writesTo = (ops: DbOp[], table: string) => ops.filter((o) => o.table === table && o.op !== 'select');

/** identity_claims rows the double answers with: [{org, platform, value, personId}] (active, linked). */
function claimsDb(claims: Array<{ org: string; platform: string; value: string; personId: string }>, extra?: (op: DbOp) => { data: unknown; error: unknown } | null) {
  let seq = 0;
  return makeFakeDb((op, terminal) => {
    const custom = extra?.(op);
    if (custom) return custom;
    const f = (k: string) => op.filters.find(([fk]) => fk === k)?.[1];
    if (op.table === 'identity_claims' && op.op === 'select') {
      const rows = claims.filter((c) => c.org === f('organization_id') && c.platform === f('platform') && c.value === f('normalized_value'));
      return { data: rows.map((r) => ({ person_id: r.personId })), error: null, status: 200 };
    }
    if (op.op === 'insert' || op.op === 'upsert') {
      const row = { ...(op.payload as object), id: `${op.table}-${++seq}` };
      return { data: terminal === 'many' ? [row] : row, error: null, status: 201 };
    }
    // postgrest-js always carries an HTTP status; a successful read is 200 (the production prior-contribution lookup
    // refuses any other status, so a status-less double would be unfaithful).
    return { data: terminal === 'many' ? [] : null, error: null, status: 200 };
  });
}

beforeEach(() => { resolvePersonMock.mockClear(); resetBridgeCounters(); });

describe('verification rule (verifiedIdentity.ts)', () => {
  it('extracts only <platform>:user string keys; contact_id counts as a social identifier', () => {
    expect(socialHandlePairs({ 'reddit:user': ' u_alice ', anonymous_id: 'a', 'x:user': 7, apollo: { external_id: '1' } }))
      .toEqual([{ platform: 'reddit', platformUserId: 'u_alice' }]);
    expect(hasSocialIdentifier({ contact_id: 'c1' })).toBe(true);
    expect(hasSocialIdentifier({ anonymous_id: 'a' })).toBe(false);
    expect(hasContactEvidence(' ', null)).toBe(false);
    expect(hasContactEvidence('A@B.com', null)).toBe(true);
    expect(normalizedSocialIdentity('LinkedIn', '@Bob')).toEqual({ platform: 'linkedin', platformUserId: 'bob' });
  });

  it('exactly one linked claim ⇒ verified; none ⇒ unverified; two ⇒ ambiguous (never picks)', async () => {
    const lookup = (ids: string[], outcome: string) => async () => ({ personId: ids.length === 1 ? ids[0] : null, outcome, candidatePersonIds: ids });
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: 'reddit', platformUserId: 'u' }], lookup(['p1'], 'matched_claim')))
      .resolves.toMatchObject({ status: 'verified', personId: 'p1', reason: 'linked_identity_claim' });
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: 'reddit', platformUserId: 'u' }], lookup([], 'unresolved')))
      .resolves.toMatchObject({ status: 'unverified', personId: null, reason: 'unresolved' });
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: 'reddit', platformUserId: 'u' }], lookup(['p1', 'p2'], 'ambiguous')))
      .resolves.toMatchObject({ status: 'unverified', personId: null, reason: 'ambiguous', candidateCount: 2 });
    // a spine match is not a handle verification
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: 'reddit', platformUserId: 'u' }], lookup(['p1'], 'matched_spine')))
      .resolves.toMatchObject({ status: 'unverified' });
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: '', platformUserId: 'u' }], lookup(['p1'], 'matched_claim')))
      .resolves.toMatchObject({ status: 'unverified', reason: 'unusable' });
  });

  it('the default lookup reads ONLY linked, active claims, tenant-scoped, and writes nothing', async () => {
    mockDbRef.current = claimsDb([{ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-a' }]);
    await expect(resolveVerifiedSocialPerson(ORG_A, [{ platform: 'Reddit', platformUserId: 'U_Alice' }])).resolves.toMatchObject({ status: 'verified', personId: 'p-a' });
    await expect(resolveVerifiedSocialPerson(ORG_B, [{ platform: 'reddit', platformUserId: 'u_alice' }])).resolves.toMatchObject({ status: 'unverified' });
    const claimReads = mockDbRef.current.ops.filter((o) => o.table === 'identity_claims');
    expect(claimReads.length).toBeGreaterThan(0);
    for (const o of claimReads) {
      expect(o.op).toBe('select');
      expect(o.filters).toEqual(expect.arrayContaining([['revoked_at', null], ['claim_type', 'external_id']]));
    }
    for (const t of PERSON_TABLES) expect(writesTo(mockDbRef.current.ops, t)).toEqual([]);
  });
});

describe('adoption identity port: never creates a person from a bare handle', () => {
  function ingestorWithDefaultPort() {
    const { sink, emitted } = createInMemorySink();
    return { ingestor: createLeadIntelligenceIngestor({ sink, identity: createUnifiedPersonIdentityPort(), now: () => 't' }), emitted };
  }

  it('unverified community author ⇒ lead WITHOUT a person, handle kept as evidence, no person write', async () => {
    mockDbRef.current = claimsDb([]);
    const { ingestor, emitted } = ingestorWithDefaultPort();
    await adoptLeadAsync('community', withCommunityAuthorIdentity(feedItem(ORG_A)), ingestor);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].unifiedPersonId).toBeNull();
    expect(emitted[0].identity).toMatchObject({ platform: 'reddit', platformUserId: 'u_alice' });
    expect(emitted[0].identity.externalKeys).toMatchObject({ 'reddit:user': 'u_alice' });
    expect(emitted[0].sourceRef).toEqual({ table: 'opportunity_feed_items', id: 'feed-1' });
    expect(resolvePersonMock).not.toHaveBeenCalled();
    for (const t of PERSON_TABLES) expect(writesTo(mockDbRef.current.ops, t)).toEqual([]);
  });

  it('unverified engagement author (handle + contact_id) ⇒ no person, no resolveUnifiedPerson', async () => {
    mockDbRef.current = claimsDb([]);
    const { ingestor, emitted } = ingestorWithDefaultPort();
    await adoptLeadAsync('engagement', { id: 's1', organization_id: ORG_A, source_type: 'engagement', platform: 'linkedin', platform_user_id: 'li_bob', contact_id: 'c9', intent_score: 0.9 }, ingestor);
    expect(emitted[0].unifiedPersonId).toBeNull();
    expect(emitted[0].identity).toMatchObject({ platform: 'linkedin', platformUserId: 'li_bob', contactId: 'c9' });
    expect(resolvePersonMock).not.toHaveBeenCalled();
  });

  it('a verified handle links to the EXISTING person (read-only), matchedBy verified_identity_claim', async () => {
    mockDbRef.current = claimsDb([{ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-known' }]);
    const { ingestor, emitted } = ingestorWithDefaultPort();
    await adoptLeadAsync('community', withCommunityAuthorIdentity(feedItem(ORG_A)), ingestor);
    expect(emitted[0]).toMatchObject({ unifiedPersonId: 'p-known', identityMatchedBy: VERIFIED_SOCIAL_MATCH });
    expect(resolvePersonMock).not.toHaveBeenCalled();
    for (const t of PERSON_TABLES) expect(writesTo(mockDbRef.current.ops, t)).toEqual([]);
  });

  it('contact evidence (email) still goes through W1 exactly as before', async () => {
    mockDbRef.current = claimsDb([]);
    const { ingestor, emitted } = ingestorWithDefaultPort();
    await adoptLeadAsync('website', { id: 'l1', company_id: ORG_A, email: 'a@b.com', source: 'form_embed' }, ingestor);
    expect(resolvePersonMock).toHaveBeenCalledTimes(1);
    expect(emitted[0].unifiedPersonId).toBe('up-email');
  });

  it('a non-social key (anonymous_id) keeps the existing W1 path (outside the decision)', async () => {
    const resolvePerson = jest.fn(async () => ({ unifiedPersonId: 'up-anon', matchedBy: 'created' as const, created: true }));
    const verifySocial = jest.fn();
    const port = createUnifiedPersonIdentityPort({ resolvePerson, verifySocial });
    await expect(port.resolve({ organizationId: ORG_A, externalKeys: { anonymous_id: 'anon-1' } })).resolves.toMatchObject({ unifiedPersonId: 'up-anon' });
    expect(verifySocial).not.toHaveBeenCalled();
  });

  it('same handle in two tenants: verified only where the tenant holds the claim', async () => {
    mockDbRef.current = claimsDb([{ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-a' }]);
    const { ingestor, emitted } = ingestorWithDefaultPort();
    await adoptLeadAsync('community', withCommunityAuthorIdentity(feedItem(ORG_A)), ingestor);
    await adoptLeadAsync('community', withCommunityAuthorIdentity(feedItem(ORG_B, { id: 'feed-b' })), ingestor);
    expect(emitted.map((l) => [l.organizationId, l.unifiedPersonId])).toEqual([[ORG_A, 'p-a'], [ORG_B, null]]);
  });
});

describe('bridge with its REAL production deps (PostgREST double): acceptance #3', () => {
  it('unverified handle with no existing prospect ⇒ NOTHING created (no prospect, no person, no claim); the handle lookup stays tenant-scoped', async () => {
    const contributions: Array<Record<string, unknown>> = [];
    const sourceRecords: Array<Record<string, unknown>> = [];
    mockDbRef.current = claimsDb([], (op) => (op.table === 'lead_signals' && op.op === 'select'
      ? { data: listeningSignal(ORG_A), error: null } : null));
    const real = defaultBridgeDeps();
    const deps = {
      ...real,
      gate: async () => ({ allowed: true, reason: 'tenant_flag:test' }),
      // LI-2 and the provenance writer are exercised by their own suites; captured here.
      ingestSourceRecord: async (input: Record<string, unknown>) => { sourceRecords.push(input); return { sourceRecordId: 'src-1' }; },
      recordContribution: async (input: Record<string, unknown>) => { contributions.push(input); return { status: 'inserted' as const, id: 'psc-1', role: 'originating' as const, roleDowngraded: false }; },
    } as unknown as typeof real;

    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), deps);
    expect(out).toMatchObject({ status: 'skipped', reason: 'not_qualified_for_new_prospect:source_requires_review' });

    const ops = mockDbRef.current.ops;
    for (const t of PERSON_TABLES) expect(writesTo(ops, t)).toEqual([]);
    expect(resolvePersonMock).not.toHaveBeenCalled();
    expect(ops.filter((o) => o.table === 'canonical_leads' && o.op !== 'select')).toEqual([]);
    // handle lookup is tenant-scoped and keyed by the normalised identity
    const handleRead = ops.find((o) => o.table === 'canonical_leads' && o.filters.some(([k]) => k === 'contains:lead_metadata'));
    expect(handleRead?.filters).toEqual(expect.arrayContaining([['company_id', ORG_A], ['contains:lead_metadata', { sourceIdentity: { platform: 'reddit', platformUserId: 'u_alice' } }]]));
    // nothing to enrich ⇒ no source record, no contribution (evidence on the enrichment path: piProvBridgeCommunity)
    expect([sourceRecords.length, contributions.length]).toEqual([0, 0]);
  });
});

describe('G N2: real production deps, ENRICH path - evidence preserved end to end', () => {
  it('a handle prospect returned by the canonical_leads read is enriched with the full evidence (no prospect created)', async () => {
    const contributions: Array<Record<string, unknown>> = [];
    const sourceRecords: Array<Record<string, unknown>> = [];
    mockDbRef.current = claimsDb([], (op) => {
      if (op.table === 'lead_signals' && op.op === 'select') return { data: listeningSignal(ORG_A), error: null, status: 200 };
      // the tenant-scoped handle lookup answers with an existing handle-anchored prospect
      if (op.table === 'canonical_leads' && op.op === 'select' && op.filters.some(([k]) => k === 'contains:lead_metadata')) {
        return { data: [{ id: 'lead-handle' }], error: null, status: 200 };
      }
      return null;
    });
    const real = defaultBridgeDeps();
    const deps = {
      ...real,
      gate: async () => ({ allowed: true, reason: 'tenant_flag:test' }),
      ingestSourceRecord: async (input: Record<string, unknown>) => { sourceRecords.push(input); return { sourceRecordId: 'src-1' }; },
      recordContribution: async (input: Record<string, unknown>) => { contributions.push(input); return { status: 'inserted' as const, id: 'psc-1', role: 'contributing' as const, roleDowngraded: false }; },
    } as unknown as typeof real;

    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), deps);
    expect(out).toMatchObject({ status: 'bridged', identityStatus: 'unverified', personId: null, prospectId: 'lead-handle', prospectPath: 'existing_handle', leadCreated: false });

    const ops = mockDbRef.current.ops;
    for (const t of PERSON_TABLES) expect(writesTo(ops, t)).toEqual([]);
    expect(ops.filter((o) => o.table === 'canonical_leads' && o.op !== 'select')).toEqual([]); // enriched, never created
    expect(sourceRecords[0]).toMatchObject({ organizationId: ORG_A, personId: null, provider: 'community', sourceRecordId: 'feed-1' });
    expect((sourceRecords[0].rawPayload as Record<string, Record<string, unknown>>).opportunity_feed_item.author_metadata).toMatchObject({ platform_user_id: 'u_alice', author_handle: 'alice' });
    expect(contributions[0]).toMatchObject({
      organizationId: ORG_A, canonicalLeadId: 'lead-handle', platform: 'reddit', sourceUrl: 'https://reddit.com/r/saas/comments/abc',
      observedAt: '2026-10-29T09:00:00.000Z', opportunityFeedItemId: 'feed-1', leadSignalId: 'sig-1', contactId: 'contact-1',
    });
    expect(contributions[0].evidence).toMatchObject({
      sourceIdentity: { platform: 'reddit', platformUserId: 'u_alice', authorHandle: 'alice' },
      identityVerification: { status: 'unverified' },
    });
  });
});

describe('acceptance #4: later verification links the person to the existing prospect', () => {
  it('replay of the same item after verification attaches the person; no second prospect', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(first).toMatchObject({ personId: null, identityStatus: 'unverified' });

    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    const again = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    // G N1: a replay of an already-recorded event is found by its own contribution (own_contribution).
    expect(again).toMatchObject({ prospectId: first.prospectId, prospectPath: 'own_contribution', identityStatus: 'verified', personId: 'p-verified', personAttached: true });
    expect(w.prospects).toHaveLength(1);
    expect(w.prospects[0].personId).toBe('p-verified');
  });

  it('a NEW item by the now-verified author joins the handle-anchored prospect and attaches the person', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    const second = await bridgeCommunityFeedItem(feedItem(ORG_A, { id: 'feed-2', signal_id: 'sig-2' }), w.deps);
    expect(second).toMatchObject({ prospectId: first.prospectId, prospectPath: 'existing_handle', contributionRole: 'contributing', personAttached: true });
    // and from then on the person path finds it
    const third = await bridgeCommunityFeedItem(feedItem(ORG_A, { id: 'feed-3', signal_id: 'sig-3' }), w.deps);
    expect(third).toMatchObject({ prospectId: first.prospectId, prospectPath: 'existing_person' });
    expect(w.prospects).toHaveLength(1);
  });

  it('a prospect already anchored to a different person is never re-anchored', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.prospects.push({ id: 'lead-x', org: ORG_A, key: 'community:feed-1', personId: 'p-other', source: 'community', metadata: {} });
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out).toMatchObject({ prospectId: 'lead-x', personAttached: false });
    expect(w.prospects[0].personId).toBe('p-other');
  });

  it('a revoked or unlinked claim does not verify', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p1', revokedAt: '2026-10-01T00:00:00Z' });
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: null });
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out).toMatchObject({ identityStatus: 'unverified', personId: null });
  });
});

describe('cross-tenant isolation of the same handle', () => {
  it('two tenants keep separate handle-only prospects; a claim in one tenant verifies nothing in the other', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.gateOpen.add(ORG_B);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-a');
    seedHandleProspect(w, ORG_B, 'reddit', 'u_alice', 'lead-b');
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-a' });
    const a = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    const b = await bridgeCommunityFeedItem(feedItem(ORG_B, { id: 'feed-b', signal_id: null }), w.deps);
    expect(a).toMatchObject({ identityStatus: 'verified', personId: 'p-a' });
    expect(b).toMatchObject({ identityStatus: 'unverified', personId: null, prospectPath: 'existing_handle', prospectId: 'lead-b' });
    expect(a.prospectId).toBe('lead-a');
    expect(a.prospectId).not.toBe(b.prospectId);
    // a second ORG_B item joins ORG_B's prospect, never ORG_A's
    const b2 = await bridgeCommunityFeedItem(feedItem(ORG_B, { id: 'feed-b2', signal_id: null }), w.deps);
    expect(b2).toMatchObject({ prospectId: b.prospectId, prospectPath: 'existing_handle' });
    expect(w.prospects.filter((p) => p.org === ORG_B)).toHaveLength(1);
  });
});

describe('G N1 (2026-12-09): a replay after identity verification never writes a duplicate contribution', () => {
  it('CRITICAL: the replayed event stays on the lead it was first recorded on (own_contribution) - no new row', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    const handleLead = seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(first).toMatchObject({ status: 'bridged', prospectId: handleLead });
    expect(w.contributions).toHaveLength(1);

    // Later the author is verified, and that person already anchors a DIFFERENT prospect (e.g. from discovery).
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    w.prospects.push({ id: 'lead-s', org: ORG_A, key: 'apollo:1', personId: 'p-verified', source: 'apollo', metadata: {} });

    const replay = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(replay).toMatchObject({ status: 'bridged', reason: 'already_recorded', contribution: 'duplicate', prospectId: handleLead, prospectPath: 'own_contribution' });
    expect(w.contributions).toHaveLength(1); // no second row on the person's prospect
    expect(w.contributions.filter((c) => c.external_ref === 'community:feed-1')).toHaveLength(1);
  });

  it('CONTROL: a NEW event by the verified author still goes to the person\'s prospect', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    w.prospects.push({ id: 'lead-s', org: ORG_A, key: 'apollo:1', personId: 'p-verified', source: 'apollo', metadata: {} });
    const next = await bridgeCommunityFeedItem(feedItem(ORG_A, { id: 'feed-2', signal_id: 'sig-2' }), w.deps);
    expect(next).toMatchObject({ status: 'bridged', prospectId: 'lead-s', prospectPath: 'existing_person' });
  });

  it('the lookup is tenant-scoped: another tenant\'s contribution with the same external_ref is never used', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_B);
    w.contributions.push({ id: 'psc-x', organization_id: ORG_A, canonical_lead_id: 'lead-a', external_ref: 'community:feed-1', contribution_role: 'originating' });
    const b = await bridgeCommunityFeedItem(feedItem(ORG_B, { signal_id: null }), w.deps);
    expect(b.prospectId).not.toBe('lead-a');
  });
});

describe('G (063e12483) items 2-4: the production prior-contribution lookup and the replay attach rule', () => {
  const lookup = (handler: (op: DbOp) => { data: unknown; error: unknown; status?: number }) => {
    mockDbRef.current = makeFakeDb((op) => handler(op) as never);
    return defaultBridgeDeps().findContributionLeadByExternalRef!(ORG_A, 'community:feed-1');
  };

  it('sends the tenant filter and the deterministic tie-break', async () => {
    await lookup(() => ({ data: null, error: null, status: 200 }));
    const read = mockDbRef.current!.ops.find((o) => o.table === 'prospect_source_contributions')!;
    expect(read.filters).toEqual(expect.arrayContaining([['organization_id', ORG_A], ['external_ref', 'community:feed-1'], ['order:created_at', true], ['order:id', true]]));
  });
  it('CRITICAL: a read error throws (never "no prior contribution")', async () => {
    await expect(lookup(() => ({ data: null, error: { message: 'boom' }, status: 500 }))).rejects.toThrow(/lookup failed: boom/);
  });
  it('CRITICAL: the postgrest-js blank-404 shape {status 204, data null, error null} THROWS (read failure is never absence)', async () => {
    await expect(lookup(() => ({ data: null, error: null, status: 204 }))).rejects.toThrow(/unexpected status 204/);
  });
  it('a TRUE 0-row answer (status 200, data null) is absence -> null', async () => {
    await expect(lookup(() => ({ data: null, error: null, status: 200 }))).resolves.toBeNull();
  });
  it('a found contribution returns its lead', async () => {
    await expect(lookup(() => ({ data: { canonical_lead_id: 'lead-h' }, error: null, status: 200 }))).resolves.toBe('lead-h');
  });

  it.each([['without', false], ['with', true]] as const)('CRITICAL item 4: the N1 replay never attaches the person when it anchors ANOTHER prospect (%s resolveSurvivors)', async (_l, wireSurvivors) => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    if (wireSurvivors) (w.deps as any).resolveSurvivors = async (_org: string, ids: string[]) => new Map(ids.map((i) => [i, i]));
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    w.prospects.push({ id: 'lead-s', org: ORG_A, key: 'apollo:1', personId: 'p-verified', source: 'apollo', metadata: {} });
    const replay = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(replay).toMatchObject({ prospectId: 'lead-h', prospectPath: 'own_contribution', personAttached: false });
    expect(w.prospects.find((p) => p.id === 'lead-h')!.personId).toBeNull();
  });
});

describe('G (e3b4c2f2b) items 1-2: every production lookup refuses a non-answer', () => {
  const deps = () => defaultBridgeDeps();
  const withDb = (answer: { data: unknown; error: unknown; status?: number }) => { mockDbRef.current = makeFakeDb(() => answer as never); };

  it('CRITICAL item 1: the issue-295 shape (404 + JSON array -> status 200, data []) is NOT absence for the single-row lookup', async () => {
    withDb({ data: [], error: null, status: 200 });
    await expect(deps().findContributionLeadByExternalRef!(ORG_A, 'community:feed-1')).rejects.toThrow(/unexpected array answer/);
  });

  it.each([[{ canonical_lead_id: null }], [{}], [{ canonical_lead_id: 42 }], [{ canonical_lead_id: '' }]])('CRITICAL combined G NB-3: a PRESENT row without a valid canonical_lead_id (%j) throws - never "no prior lead"', async (data) => {
    withDb({ data, error: null, status: 200 });
    await expect(deps().findContributionLeadByExternalRef!(ORG_A, 'community:feed-1')).rejects.toThrow(/without a valid canonical_lead_id/);
  });

  it('CONTROL: a real absence (200, data null) is null; a valid row returns its lead id', async () => {
    withDb({ data: null, error: null, status: 200 });
    await expect(deps().findContributionLeadByExternalRef!(ORG_A, 'community:feed-1')).resolves.toBeNull();
    withDb({ data: { canonical_lead_id: 'lead-1' }, error: null, status: 200 });
    await expect(deps().findContributionLeadByExternalRef!(ORG_A, 'community:feed-1')).resolves.toBe('lead-1');
  });

  it.each(['findProspectsForPerson', 'findProspectsForHandle'] as const)('CRITICAL item 2: %s throws on the blank-404 shape (204, data null, error null) - never []', async (fn) => {
    withDb({ data: null, error: null, status: 204 });
    const call = fn === 'findProspectsForPerson'
      ? deps().findProspectsForPerson(ORG_A, 'p-1')
      : deps().findProspectsForHandle(ORG_A, 'reddit', 'u_alice');
    await expect(call).rejects.toThrow(/unexpected status 204/);
  });

  it.each(['findProspectsForPerson', 'findProspectsForHandle'] as const)('%s: a non-list 200 throws; a real list (and a real empty list) is returned', async (fn) => {
    const run = () => (fn === 'findProspectsForPerson' ? deps().findProspectsForPerson(ORG_A, 'p-1') : deps().findProspectsForHandle(ORG_A, 'reddit', 'u_alice'));
    withDb({ data: null, error: null, status: 200 });
    await expect(run()).rejects.toThrow(/expected a list/);
    withDb({ data: [{ id: 'l1' }, { id: 'l2' }], error: null, status: 200 });
    await expect(run()).resolves.toEqual(['l1', 'l2']);
    withDb({ data: [], error: null, status: 200 });
    await expect(run()).resolves.toEqual([]);
  });

  // Combined G short item 1: the "omitted" half of NB-4. A throw FROM the attach write may have committed, so the
  // result must NOT claim personAttached:false (lost-response rule): the key is absent.
  const attachThrowsReplay = async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    (w.deps as any).findProspectsForPerson = async () => [];
    (w.deps as any).attachPersonToProspect = async () => { throw new Error('socket hang up after the UPDATE was sent'); };
    return bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
  };
  it('CRITICAL: the attach WRITE throws -> failed, and personAttached is OMITTED (unknown), never claimed false', async () => {
    const r = await attachThrowsReplay();
    expect(r).toMatchObject({ status: 'failed' });
    expect(String(r.reason)).toMatch(/^person_attach_failed:/);
    expect('personAttached' in r).toBe(false);
  });
  it('MUTATION CONTROL: a bridgeCore that ALWAYS emits personAttached:false on person_attach_failed goes red here', async () => {
    const fs = require('fs');
    const path = require('path');
    const file = path.join(__dirname, '../../services/prospectProvenance/bridge/bridgeCore.ts');
    const src: string = fs.readFileSync(file, 'utf8');
    const mutated = src.replace('...(attachWriteStarted ? {} : { personAttached: false }),', 'personAttached: false,');
    expect(mutated).not.toBe(src); // the mutation applies to the real source
    // The mutant is written as a SIBLING file (its relative imports resolve), loaded through jest's own transform, and
    // always deleted. Nothing in the real source is changed.
    const mutantFile = path.join(path.dirname(file), `bridgeCore.mutant-${process.pid}.tmp.ts`);
    let r: any;
    fs.writeFileSync(mutantFile, mutated);
    try {
      jest.isolateModules(() => { r = require(mutantFile); });
    } finally {
      fs.unlinkSync(mutantFile);
    }
    expect(fs.existsSync(mutantFile)).toBe(false);
    // Drive the MUTATED core with the same world as the real test; the "omitted" assertion must fail on it.
    const { bridgeSourceEvent } = r;
    expect(typeof bridgeSourceEvent).toBe('function');
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    (w.deps as any).findProspectsForPerson = async () => [];
    (w.deps as any).attachPersonToProspect = async () => { throw new Error('socket hang up'); };
    const { buildCommunityFeedEvent } = require('../../services/prospectProvenance/communityBridge');
    const built = buildCommunityFeedEvent(feedItem(ORG_A), await w.deps.loadLeadSignal(ORG_A, String(feedItem(ORG_A).signal_id)));
    const mutatedOut = await bridgeSourceEvent(built.event, w.deps);
    expect(mutatedOut.status).toBe('failed');
    expect('personAttached' in mutatedOut).toBe(true); // the variant the real test rejects
  });

  it('CRITICAL item 2 end to end: a failed person lookup during a replay FAILS CLOSED - the person is never attached', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-h');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: 'p-verified' });
    // the "does this person anchor another prospect?" read fails (what the production dep now does on a blank 404)
    (w.deps as any).findProspectsForPerson = async () => { throw new Error('canonical_leads person lookup: unexpected status 204'); };
    const replay = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(replay).toMatchObject({ status: 'failed' });
    expect(replay.personAttached).toBe(false);
    expect(w.prospects.find((p) => p.id === 'lead-h')!.personId).toBeNull();
  });
});
