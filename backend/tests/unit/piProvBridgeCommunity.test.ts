/**
 * A4 — community / listening / scheduled-detection → canonical prospect bridge.
 *
 * Exercises the real builders + the real bridge core + the real contribution
 * writer against in-memory, tenant-keyed fakes of the existing PI services.
 */
import {
  bridgeCommunityFeedItem,
  bridgeEngagementSignal,
  bridgeScheduledDetectionSignal,
  buildCommunityFeedEvent,
  buildScheduledDetectionEvent,
  categoryForFeedItem,
  feedAuthorPlatformUserId,
  withCommunityAuthorIdentity,
  getBridgeCounters,
  resetBridgeCounters,
  BRIDGE_CATEGORIES,
} from '../../services/prospectProvenance/communityBridge';
import { isSourceCategory } from '../../../lib/prospectProvenance/contract';
import { makeWorld, feedItem, listeningSignal, engagementSignal, seedHandleProspect, ORG_A, ORG_B } from './piProvBridge.helpers';
import { SOURCE_REQUIRES_REVIEW } from '../../services/prospectProvenance/communityBridge';

// REVIEW FOR ALL SOURCES (owner 2026-12-09) supersedes owner decision 3 (2026-10-30, "discovery sources may create"):
// community / listening events never create a prospect; they may only ENRICH an existing one. Tests that needed a
// prospect seed one (seedHandleProspect); tests about creation now assert that nothing is created.

beforeEach(() => resetBridgeCounters());

describe('platform_user_id nesting fix', () => {
  it('reads the author id from author_metadata (where the feed stores it)', () => {
    expect(feedAuthorPlatformUserId(feedItem(ORG_A))).toBe('u_alice');
    expect(feedAuthorPlatformUserId(feedItem(ORG_A, { author_metadata: {} }))).toBeNull();
  });

  it('lifts it to the top level for adoption, preserving every original key', () => {
    const feed = feedItem(ORG_A);
    const row = withCommunityAuthorIdentity(feed);
    expect(row.platform_user_id).toBe('u_alice');
    for (const k of Object.keys(feed)) expect(row[k]).toBe(feed[k]);
    // a top-level value is never overwritten
    expect(withCommunityAuthorIdentity({ ...feed, platform_user_id: 'x' }).platform_user_id).toBe('x');
    // nothing to lift → same object
    const bare = feedItem(ORG_A, { author_metadata: {} });
    expect(withCommunityAuthorIdentity(bare)).toBe(bare);
  });
});

describe('category is decided explicitly from data', () => {
  it('feed item from a listening execution ⇒ social_listening; none ⇒ community', () => {
    expect(categoryForFeedItem(feedItem(ORG_A))).toBe('social_listening');
    // execution row deleted (FK SET NULL) but the trace still names it
    expect(categoryForFeedItem(feedItem(ORG_A, { listening_execution_id: null }))).toBe('social_listening');
    expect(categoryForFeedItem(feedItem(ORG_A, { listening_execution_id: null, explanation: {} }))).toBe('community');
  });

  it('scheduled detection listening ⇒ social_listening; an engagement signal is routed to engagement', () => {
    const l = buildScheduledDetectionEvent(listeningSignal(ORG_A, { metadata: { job_id: 'job-1', posted_at: '2026-10-28T00:00:00Z' } }));
    expect(l.ok && l.event.sourceCategory).toBe('social_listening');
    const e = buildScheduledDetectionEvent(engagementSignal(ORG_A));
    expect(e.ok && e.event.sourceCategory).toBe('engagement');
  });

  it('every category the bridge emits is in the contract vocabulary', () => {
    expect(BRIDGE_CATEGORIES).toEqual(['community', 'social_listening', 'engagement']);
    for (const c of BRIDGE_CATEGORIES) expect(isSourceCategory(c)).toBe(true);
  });
});

describe('community feed → canonical prospect: evidence preserved', () => {
  it('records category, platform, url, observedAt (posted_at), run id and signal refs', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A));
    const existing = seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');

    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);

    expect(out).toMatchObject({ status: 'bridged', reason: 'recorded', leadCreated: false, prospectPath: 'existing_handle', contribution: 'inserted', contributionRole: 'contributing', externalRef: 'community:feed-1', identityStatus: 'unverified', personId: null, prospectId: existing });
    // Enriched the existing prospect; no prospect was created.
    expect(w.prospects).toHaveLength(1);
    expect(w.calls).not.toContain('resolveOrCreateProspect');
    expect(w.calls).not.toContain('attachPersonToProspect');
    expect(w.sourceRecords).toEqual([expect.objectContaining({ org: ORG_A, provider: 'community', recordId: 'feed-1', runId: 'exec-1', observedAt: '2026-10-29T09:00:00.000Z', personId: null })]);

    expect(w.contributions).toHaveLength(1);
    const c = w.contributions[0];
    expect(c).toMatchObject({
      organization_id: ORG_A,
      canonical_lead_id: out.prospectId,
      contribution_role: 'contributing',
      source_category: 'social_listening',
      external_ref: 'community:feed-1',
      source_record_id: out.sourceRecordId,
      platform: 'reddit',
      source_url: 'https://reddit.com/r/saas/comments/abc',
      observed_at: '2026-10-29T09:00:00.000Z',
      ingestion_run_id: 'exec-1',
      opportunity_feed_item_id: 'feed-1',
      lead_signal_id: 'sig-1',
      contact_id: 'contact-1',
      engagement_message_id: null,
    });
    expect(c.evidence).toMatchObject({
      observedAtBasis: 'posted_at',
      listeningExecutionId: 'exec-1',
      clusterId: 'cluster-1',
      clusterKey: 'k1',
      sourceIdentifier: 'saas',
      opportunityType: 'buying_intent',
      signalSourceId: 't3_abc',
      scores: { scale: 'unit', opportunity: 0.8, confidence: 0.7, urgency: 0.4 },
      sourceIdentity: { platform: 'reddit', platformUserId: 'u_alice', authorHandle: 'alice', normalized: { platform: 'reddit', platformUserId: 'u_alice' } },
      identityVerification: { status: 'unverified', reason: 'unresolved' },
    });
  });

  it('observedAt falls back to source_trace.detected_at when the post time is unknown (documented order)', () => {
    const built = buildCommunityFeedEvent(feedItem(ORG_A), listeningSignal(ORG_A, { metadata: {} }));
    expect(built.ok && [built.event.observedAt, built.event.observedAtBasis]).toEqual(['2026-10-29T10:00:00.000Z', 'source_trace_detected_at']);
    const noTrace = buildCommunityFeedEvent(feedItem(ORG_A, { explanation: {} }), null);
    expect(noTrace.ok && noTrace.event.observedAtBasis).toBe('feed_created_at');
  });

  it('CRITICAL: REVIEW FOR ALL SOURCES - a community / listening item with no existing prospect creates NOTHING', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A));
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out).toMatchObject({ status: 'skipped', reason: `not_qualified_for_new_prospect:${SOURCE_REQUIRES_REVIEW}` });
    expect([w.prospects.length, w.sourceRecords.length, w.contributions.length]).toEqual([0, 0, 0]);
    expect(w.calls).not.toContain('resolveOrCreateProspect');
  });

  it('a missing lead_signals row degrades to feed-only evidence (no url, no contact) rather than dropping it', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out.status).toBe('bridged');
    expect(w.contributions[0]).toMatchObject({ source_url: null, contact_id: null, lead_signal_id: 'sig-1' });
  });
});

describe('idempotency', () => {
  it('a replay of the same feed item converges: one prospect, one source record, one contribution', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A));
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    const second = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(second).toMatchObject({ status: 'bridged', reason: 'already_recorded', contribution: 'duplicate', prospectId: first.prospectId, prospectPath: 'own_contribution' }); // G N1
    expect([w.prospects.length, w.sourceRecords.length, w.contributions.length]).toEqual([1, 1, 1]);
  });

  it('a retry after a failed source-record write still records the contribution', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A));
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    w.failNext.ingestSourceRecord = new Error('boom');
    const failed = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(failed).toMatchObject({ status: 'failed', reason: 'source_record_failed:boom' });
    expect(w.prospects).toHaveLength(1);
    expect(w.contributions).toHaveLength(0);

    const retried = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(retried).toMatchObject({ status: 'bridged', prospectPath: 'existing_handle', contributionRole: 'contributing' });
    expect(w.prospects).toHaveLength(1);
  });

  it('a second item by the SAME author contributes to the existing prospect — never a second canonical lead', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    const second = await bridgeCommunityFeedItem(feedItem(ORG_A, { id: 'feed-2', signal_id: 'sig-2' }), w.deps);
    expect(second).toMatchObject({ status: 'bridged', prospectPath: 'existing_handle', leadCreated: false, contributionRole: 'contributing', prospectId: first.prospectId });
    expect(w.prospects).toHaveLength(1);
    expect(w.contributions.map((c) => [c.external_ref, c.contribution_role])).toEqual([
      ['community:feed-1', 'contributing'], ['community:feed-2', 'contributing'],
    ]);
  });

  it('when the person already has two prospects the bridge refuses rather than choosing or adding a third', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    const unifiedPersonId = 'person-verified';
    w.claims.push({ org: ORG_A, platform: 'reddit', value: 'u_alice', personId: unifiedPersonId });
    w.prospects.push({ id: 'l1', org: ORG_A, key: 'apollo:1', personId: unifiedPersonId, source: 'apollo', metadata: {} });
    w.prospects.push({ id: 'l2', org: ORG_A, key: 'csv:2', personId: unifiedPersonId, source: 'csv', metadata: {} });
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out).toMatchObject({ status: 'skipped', reason: 'ambiguous_person_prospects' });
    expect(w.prospects).toHaveLength(2);
    expect(w.contributions).toHaveLength(0);
  });
});

describe('tenant isolation', () => {
  it("two tenants' identical platform ids never cross", async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.gateOpen.add(ORG_B);
    w.signals.push(listeningSignal(ORG_A), listeningSignal(ORG_B));
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice', 'lead-a');
    seedHandleProspect(w, ORG_B, 'reddit', 'u_alice', 'lead-b');
    const a = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    const b = await bridgeCommunityFeedItem(feedItem(ORG_B, { id: 'feed-b' }), w.deps);
    expect([a.personId, b.personId]).toEqual([null, null]);
    expect(a.prospectId).not.toBe(b.prospectId);
    expect([a.prospectId, b.prospectId]).toEqual(['lead-a', 'lead-b']);
    expect(b).toMatchObject({ prospectPath: 'existing_handle', contributionRole: 'contributing' });
    for (const c of w.contributions) {
      const lead = w.prospects.find((p) => p.id === c.canonical_lead_id)!;
      expect(lead.org).toBe(c.organization_id);
    }
  });

  it('a lead_signals row of another tenant is never used as evidence', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_B)); // same id, other tenant
    seedHandleProspect(w, ORG_A, 'reddit', 'u_alice');
    await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(w.contributions[0]).toMatchObject({ contact_id: null, source_url: null });
    expect(buildCommunityFeedEvent(feedItem(ORG_A), listeningSignal(ORG_B))).toEqual({ ok: false, reason: 'signal_tenant_mismatch' });
  });

  it('only the tenant whose gate is open is bridged', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    const b = await bridgeCommunityFeedItem(feedItem(ORG_B), w.deps);
    expect(b).toMatchObject({ status: 'skipped', reason: 'gate_closed:tenant_flag:flag_not_found' });
    expect(w.prospects).toHaveLength(0);
  });
});

describe('gate closed ⇒ no canonical work at all', () => {
  it('stops after the gate: no person, prospect, source record, contribution or signal read', async () => {
    const w = makeWorld();
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(out.status).toBe('skipped');
    expect(w.calls).toEqual(['gate']);
    expect(getBridgeCounters()).toEqual({ 'community_feed.skipped.gate_closed': 1 });
  });
});

describe('identity and failure posture', () => {
  it('no author id ⇒ skipped, nothing created', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    const out = await bridgeCommunityFeedItem(feedItem(ORG_A, { author_metadata: {} }), w.deps);
    expect(out).toMatchObject({ status: 'skipped', reason: 'no_resolvable_identity' });
    expect(w.prospects).toHaveLength(0);
  });

  it('failures are returned and counted, never thrown', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.failNext.resolveVerifiedPerson = new Error('db down');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(bridgeCommunityFeedItem(feedItem(ORG_A), w.deps)).resolves.toMatchObject({ status: 'failed', reason: 'identity_failed:db down' });
    w.failNext.loadLeadSignal = new Error('timeout');
    await expect(bridgeCommunityFeedItem(feedItem(ORG_A), w.deps)).resolves.toMatchObject({ status: 'failed', reason: 'signal_load_failed:timeout' });
    const throwingGate = { ...w.deps, gate: async () => { throw new Error('x'); } };
    await expect(bridgeCommunityFeedItem(feedItem(ORG_A), throwingGate)).resolves.toMatchObject({ status: 'skipped' });
    expect(getBridgeCounters()).toMatchObject({ 'community_feed.failed.identity_failed': 1, 'community_feed.failed.signal_load_failed': 1 });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('engagement signal → canonical prospect', () => {
  it('records category engagement with the engagement_message_id and the campaign post (enrichment path)', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    // Owner 2026-12-09 (REVIEW FOR ALL): engagement never CREATES a prospect, so the evidence is checked on the
    // enrichment path - an existing prospect for a verified person with this handle.
    w.claims.push({ org: ORG_A, platform: 'linkedin', value: 'li_bob', personId: 'p-bob' });
    w.prospects.push({ id: 'lead-apollo', org: ORG_A, key: 'apollo:1', personId: 'p-bob', source: 'apollo', metadata: {} });
    const out = await bridgeEngagementSignal(engagementSignal(ORG_A, { platform_user_id: 'li_bob' }), w.deps);
    expect(out).toMatchObject({ status: 'bridged', externalRef: 'engagement:msg-1', contributionRole: 'contributing', prospectId: 'lead-apollo', leadCreated: false });
    expect(w.contributions[0]).toMatchObject({
      source_category: 'engagement', platform: 'linkedin', engagement_message_id: 'msg-1', lead_signal_id: 'esig-1',
      contact_id: 'contact-9', observed_at: '2026-10-29T08:30:00.000Z', ingestion_run_id: null,
    });
    expect(w.contributions[0].evidence).toMatchObject({ scheduledPostId: 'sp-77', threadId: 'thread-1', observedAtBasis: 'message_created_at' });
    expect(w.prospects).toHaveLength(1); // enriched, never created
    expect(w.prospects[0]).toMatchObject({ key: 'apollo:1', source: 'apollo' });
  });

  it('the same author seen through listening and engagement on the same platform joins one prospect', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    const existing = seedHandleProspect(w, ORG_A, 'linkedin', 'li_bob');
    const viaFeed = await bridgeCommunityFeedItem(feedItem(ORG_A, { platform: 'linkedin', author_metadata: { platform_user_id: 'li_bob' } }), w.deps);
    const viaEngagement = await bridgeEngagementSignal(engagementSignal(ORG_A), w.deps);
    expect(viaFeed).toMatchObject({ prospectId: existing, prospectPath: 'existing_handle' });
    expect(viaEngagement).toMatchObject({ prospectId: existing, prospectPath: 'existing_handle', contributionRole: 'contributing' });
    expect(w.prospects).toHaveLength(1);
  });
});

describe('scheduled lead detection → canonical prospect', () => {
  it('loads the persisted signal (tenant-scoped) and records social_listening with the job as run id', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A, {
      id: 'sig-job', source_id: 'https://x.com/a/status/1', platform: 'twitter', platform_user_id: 'carol',
      metadata: { job_id: 'job-9', mode: 'REACTIVE', posted_at: '2026-10-27T00:00:00.000Z', source_url: 'https://x.com/a/status/1', signal_type: 'EXPLICIT' },
    }));
    const existing = seedHandleProspect(w, ORG_A, 'twitter', 'carol');
    const out = await bridgeScheduledDetectionSignal(ORG_A, 'sig-job', w.deps);
    expect(out).toMatchObject({ status: 'bridged', externalRef: 'lead_detection:sig-job', prospectId: existing, leadCreated: false });
    expect(w.contributions[0]).toMatchObject({
      source_category: 'social_listening', platform: 'twitter', source_url: 'https://x.com/a/status/1',
      observed_at: '2026-10-27T00:00:00.000Z', ingestion_run_id: 'job-9', lead_signal_id: 'sig-job',
    });
    expect(w.prospects).toHaveLength(1); // enriched, never created
  });

  it('CRITICAL: REVIEW FOR ALL SOURCES - a scheduled-detection (listening job) signal with no existing prospect creates NOTHING', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A, { id: 'sig-job', source_id: 'https://x.com/a/status/1', platform: 'twitter', platform_user_id: 'carol', metadata: { job_id: 'job-9', posted_at: '2026-10-27T00:00:00.000Z' } }));
    const out = await bridgeScheduledDetectionSignal(ORG_A, 'sig-job', w.deps);
    expect(out).toMatchObject({ status: 'skipped', reason: `not_qualified_for_new_prospect:${SOURCE_REQUIRES_REVIEW}` });
    expect([w.prospects.length, w.contributions.length]).toEqual([0, 0]);
    expect(w.calls).not.toContain('resolveOrCreateProspect');
  });

  it("never reads another tenant's signal", async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_B, { id: 'sig-x' }));
    await expect(bridgeScheduledDetectionSignal(ORG_A, 'sig-x', w.deps)).resolves.toMatchObject({ status: 'failed', reason: 'signal_not_found' });
    expect(w.prospects).toHaveLength(0);
  });
});

describe('G N3 (2026-12-09)', () => {
  it('own_key: a replay against a pre-existing OWN-KEY prospect stays on it (no second prospect, duplicate contribution)', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    w.signals.push(listeningSignal(ORG_A));
    // a prospect keyed by this event's own external_ref (e.g. created before REVIEW FOR ALL SOURCES)
    w.prospects.push({ id: 'lead-own', org: ORG_A, key: 'community:feed-1', personId: null, source: 'community', metadata: {} });
    const first = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(first).toMatchObject({ status: 'bridged', prospectId: 'lead-own', prospectPath: 'own_key' });
    const again = await bridgeCommunityFeedItem(feedItem(ORG_A), w.deps);
    expect(again).toMatchObject({ prospectId: 'lead-own', contribution: 'duplicate' });
    expect([w.prospects.length, w.contributions.length]).toEqual([1, 1]);
  });

  it('the engagement qualification VERDICT is recorded as evidence ({rule, qualified, reason}), creation still refused', async () => {
    const w = makeWorld();
    w.gateOpen.add(ORG_A);
    seedHandleProspect(w, ORG_A, 'linkedin', 'li_bob');
    await bridgeEngagementSignal(engagementSignal(ORG_A, { platform_user_id: 'li_bob', intent_score: 0.9 }), w.deps);
    expect(w.contributions[0].evidence).toMatchObject({
      qualification: { rule: 'engagement.high_intent.v1', qualified: true, reason: 'high_intent', intentScore: 0.9 },
      newProspectRule: { allowed: false, reason: 'engagement_requires_review' },
    });
  });
});
