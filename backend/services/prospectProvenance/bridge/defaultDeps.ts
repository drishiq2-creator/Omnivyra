/**
 * Production wiring for the bridge: every dependency is an EXISTING PI service.
 *
 *   gate                    leadIngestion/orchestrator.resolveLeadIngestionGate
 *                           (ENABLE_LEAD_INGESTION kill switch AND tenant `lead_ingestion` flag)
 *   resolveVerifiedPerson   verifiedIdentity.resolveVerifiedSocialPerson → shadowResolver (READ-ONLY;
 *                           never creates a person — owner decision 2026-10-30)
 *   attachPersonToProspect  prospectIdentity/prospectResolution.attachPersonToProspect (never re-anchors)
 *   findProspectByKey       prospectIdentity/prospectResolution.resolveProspectShadow (read-only)
 *   resolveOrCreateProspect prospectIdentity/prospectResolution.resolveOrCreateProspect (WS-1)
 *   ingestSourceRecord      prospectIdentity/ingestionBoundary.ingestSourceRecord (LI-2, sole evidence store)
 *   recordContribution      prospectProvenance/contributionWriter.recordSourceContribution (sole provenance writer)
 *   reconcileVerifiedIdentity prospectProvenance/identityReconciliation.reconcileVerifiedSocialIdentity (closure-B;
 *                           aliases only on the verified-identity rule; append-only)
 *   resolveSurvivors        prospectProvenance/prospectAliasStore.readProspectAliases + the pure resolver
 *                           (tenant-scoped; an unreadable store resolves every id to itself)
 *
 * Modules are loaded LAZILY (on first use), for two reasons:
 *   1. `canonicalLeadSignalService` and `opportunityFeedService` are imported by
 *      many modules; a static import of the ingestion orchestrator from them
 *      would drag the whole PI graph into every importer and risk a cycle.
 *   2. With the gate closed (production default) the bridge does no I/O beyond
 *      the free kill-switch check, and loads nothing else.
 *
 * The three reads below (`findProspectsForPerson`, `findProspectsForHandle`, `loadLeadSignal`) are
 * tenant-filtered reads, not writers. `findProspectsForPerson` is proposed for
 * `prospectResolution.ts` (owned by Agent 2) — see the A4 report.
 */
import type { BridgeDeps } from './types';

let cached: BridgeDeps | null = null;

/**
 * A read failure is NEVER an empty answer (G on 063e12483 / e3b4c2f2b). postgrest-js 2.105.3 (dist/index.cjs:359-384):
 *   - a TRUE 0-row maybeSingle  -> status 200, data null            (absence)
 *   - a blank 404               -> status 204, data null, error null (NOT an answer)
 *   - a 404 with a JSON-array body (issue 295) -> status 200, data [] (for maybeSingle: NOT a row; for a list it is
 *     indistinguishable from a real empty list by design of the library)
 * Throws on an error, on any status but 200, and on a shape that is not what the read asked for.
 */
type ReadAnswer = { data: unknown; error: { message?: string } | null; status?: number };
export function okMaybeSingle(answer: ReadAnswer, what: string): unknown {
  if (answer.error) throw new Error(`${what} failed: ${answer.error.message ?? 'error'}`);
  if (answer.status !== 200) throw new Error(`${what}: unexpected status ${answer.status}`);
  if (Array.isArray(answer.data)) throw new Error(`${what}: unexpected array answer to a single-row read`);
  return answer.data ?? null;
}
export function okList(answer: ReadAnswer, what: string): unknown[] {
  if (answer.error) throw new Error(`${what} failed: ${answer.error.message ?? 'error'}`);
  if (answer.status !== 200) throw new Error(`${what}: unexpected status ${answer.status}`);
  if (!Array.isArray(answer.data)) throw new Error(`${what}: expected a list, got ${answer.data === null ? 'null' : typeof answer.data}`);
  return answer.data;
}

export function defaultBridgeDeps(): BridgeDeps {
  if (cached) return cached;
  cached = {
    gate: async (organizationId) => {
      const { resolveLeadIngestionGate } = await import('../../leadIngestion/orchestrator');
      return resolveLeadIngestionGate(organizationId);
    },
    resolveVerifiedPerson: async (organizationId, platform, platformUserId) => {
      const { resolveVerifiedSocialPerson } = await import('./verifiedIdentity');
      return resolveVerifiedSocialPerson(organizationId, [{ platform, platformUserId }]);
    },
    findContributionLeadByExternalRef: async (organizationId, externalRef) => {
      const { ownedDbTable } = await import('../../../db/writeOwner');
      const answer = await ownedDbTable('prospect_source_contributions')
        .select('canonical_lead_id')
        .eq('organization_id', organizationId)  // tenant boundary — never optional
        .eq('external_ref', externalRef)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })       // deterministic tie-break
        .limit(1)
        .maybeSingle();
      const row = okMaybeSingle(answer, 'prospect_source_contributions external_ref lookup') as { canonical_lead_id?: unknown } | null;
      if (!row) return null;
      // Combined G NB-3: a PRESENT row without a valid lead id is not absence (it would read as "no prior lead").
      if (typeof row.canonical_lead_id !== 'string' || row.canonical_lead_id === '') {
        throw new Error('prospect_source_contributions external_ref lookup: a row without a valid canonical_lead_id');
      }
      return row.canonical_lead_id;
    },
    findProspectByKey: async (organizationId, externalLeadKey, source) => {
      const { resolveProspectShadow } = await import('../../prospectIdentity/prospectResolution');
      const r = await resolveProspectShadow(organizationId, { externalLeadKey, source });
      return r.outcome === 'matched' ? r.prospectId : null;
    },
    findProspectsForPerson: async (organizationId, personId) => {
      const { ownedDbTable } = await import('../../../db/writeOwner');
      const answer = await ownedDbTable('canonical_leads')
        .select('id')
        .eq('company_id', organizationId)       // tenant boundary — never optional
        .eq('unified_person_id', personId)
        .order('created_at', { ascending: true })
        .limit(2);
      // A failed read must never become [] here: [] makes personElsewhere false and ALLOWS an attach.
      return (okList(answer, 'canonical_leads person lookup') as Array<{ id: string }>).map((r) => r.id);
    },
    findProspectsForHandle: async (organizationId, platform, normalizedPlatformUserId) => {
      const { ownedDbTable } = await import('../../../db/writeOwner');
      const answer = await ownedDbTable('canonical_leads')
        .select('id')
        .eq('company_id', organizationId)       // tenant boundary — never optional
        .contains('lead_metadata', { sourceIdentity: { platform, platformUserId: normalizedPlatformUserId } })
        .order('created_at', { ascending: true })
        .limit(2);
      return (okList(answer, 'canonical_leads handle lookup') as Array<{ id: string }>).map((r) => r.id);
    },
    reconcileVerifiedIdentity: async (organizationId, platform, platformUserId) => {
      const { reconcileVerifiedSocialIdentity } = await import('../identityReconciliation');
      const r = await reconcileVerifiedSocialIdentity(organizationId, { platform, platformUserId });
      return { status: r.status, survivorId: r.survivorId };
    },
    resolveSurvivors: async (organizationId, prospectIds) => {
      const { readProspectAliases } = await import('../prospectAliasStore');
      const { aliasIndexOf, terminalSurvivorOf } = await import('../../../../lib/prospectProvenance/prospectAliases');
      const read = await readProspectAliases(organizationId);
      const out = new Map<string, string>();
      if (read.status !== 'ok') return out; // unreadable ⇒ every id is its own survivor
      const index = aliasIndexOf(organizationId, read.aliases);
      for (const id of prospectIds) {
        const t = terminalSurvivorOf(index, id);
        out.set(id, t === String(id).trim().toLowerCase() ? id : t);
      }
      return out;
    },
    attachPersonToProspect: async (organizationId, prospectId, personId) => {
      const { attachPersonToProspect } = await import('../../prospectIdentity/prospectResolution');
      return attachPersonToProspect(organizationId, prospectId, personId);
    },
    resolveOrCreateProspect: async (organizationId, candidate, at) => {
      const { resolveOrCreateProspect } = await import('../../prospectIdentity/prospectResolution');
      return resolveOrCreateProspect(organizationId, candidate, at);
    },
    ingestSourceRecord: async (input, at) => {
      const { ingestSourceRecord } = await import('../../prospectIdentity/ingestionBoundary');
      return ingestSourceRecord(input, at);
    },
    recordContribution: async (input) => {
      const { recordSourceContribution } = await import('../contributionWriter');
      return recordSourceContribution(input);
    },
    loadLeadSignal: async (organizationId, leadSignalId) => {
      const { ownedDbTable } = await import('../../../db/writeOwner');
      const { data, error } = await ownedDbTable('lead_signals')
        .select('*')
        .eq('organization_id', organizationId)  // tenant boundary — never optional
        .eq('id', leadSignalId)
        .maybeSingle();
      if (error) throw new Error(`lead_signals read failed: ${error.message}`);
      return (data as Record<string, unknown> | null) ?? null;
    },
    now: () => new Date().toISOString(),
  };
  return cached;
}
