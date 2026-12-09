/**
 * PI-LDB-5 — the mapping engine's model-facing port, bound to the ONE approved
 * AI gateway.
 *
 * ─── WHAT THIS FILE IS, AND WHAT IT DELIBERATELY IS NOT ───────────────────
 * `mappingEngine.proposeFieldMappings()` takes an optional `MappingProposer`.
 * Until now nothing supplied one, so the engine ran on its six deterministic
 * signals alone — which works, and is why the import path was never broken by
 * the absence, but it also means no column was ever mapped by semantic
 * understanding. This file is that proposer, and nothing else:
 *
 *   - It is NOT a second AI client. It calls `runBilledAiCompletion`, the
 *     existing binding helper, which reserves credits, executes through
 *     `aiGateway.runCompletionWithOperation`, and partially confirms against
 *     actual token counts. There is no direct provider call here, no API key
 *     read here, and no second credit path.
 *   - It is NOT a scorer. The model's vote is one nomination among the
 *     deterministic signals; `mappingScorer` owns the number. See the note in
 *     `mappingTypes.ts` on why `ProposalFromModel` has no confidence field.
 *   - It is NOT a writer. It returns opinions about headers. The canonical
 *     write path stays behind `ingestionBoundary` and its column allowlist.
 *
 * ─── THE THREE THINGS A MODEL MUST NOT BE ABLE TO DO ──────────────────────
 * 1. INVENT A DESTINATION. The request carries the serialised registry and the
 *    response is filtered against it here, by key. The engine filters again in
 *    `indexModelProposals`. Two independent checks on purpose: this one keeps
 *    an invented destination out of the engine at all, and the engine's keeps
 *    the guarantee even if this file is replaced by another transport. A
 *    prompt-injected `"target": "users.password_hash"` is dropped by key
 *    lookup before it is ever a candidate, and no code path turns a string
 *    from the model into a column name.
 * 2. SEE A REAL CONTACT DETAIL. Samples arrive already redacted by
 *    `redactSamples`, and this file re-asserts that with `assertRedacted`
 *    immediately before the payload leaves the process. The engine asserts it
 *    too; the duplicate is cheap and this is the last line where it still
 *    matters.
 * 3. BE CACHED. `leadAttributeMapping` is registered in `NO_CACHE_OPS`
 *    (`aiResponseCache.ts`). Caching in this platform is opt-OUT: an operation
 *    absent from that set is cached, and `aiResponseCache` persists tokenised
 *    prompt words to Redis for near-match reuse. Redaction and the no-cache
 *    registration are BOTH required; neither is sufficient alone.
 *
 * ─── WHAT HAPPENS WHEN THE GATEWAY IS UNAVAILABLE ────────────────────────
 * This function throws, and `proposeFieldMappings` catches it, records ONE
 * `degraded` entry, and completes deterministically. An AI outage, an
 * exhausted credit balance, a missing pricing row or a malformed response
 * therefore lowers the QUALITY of a suggestion; it never takes an import down
 * and never silently drops a column. That is the whole reason the port is
 * optional.
 *
 * ─── UNAPPLIED DEPENDENCY (read before judging a production failure) ─────
 * `lead_attribute_mapping` is a new credit action. `assertCanonicalCreditAction`
 * hard-fails for an action the monetization registry cannot resolve, and
 * `fetchActionPricingRow` throws for an action with no `action_pricing_config`
 * row. The registry entry ships in this change; the two catalog rows ship in
 * migration `20270211000004`, which is NOT applied anywhere real. Until it is
 * applied, this proposer throws on every call and the engine degrades to
 * deterministic mapping. That is fail-closed and costs nothing — no credits
 * are reserved and no model call is made, because the assertion runs before
 * the executor — but it does mean AI mapping is dark in production until that
 * migration lands.
 */

// TYPE-ONLY, deliberately. A value import of the billing helper pulls the whole
// billing graph — and with it `@/config`, which validates the full environment
// at module load and throws without live Supabase, Redis, OpenAI and encryption
// credentials. Every existing billed caller in this repo therefore reaches it
// through `await import(...)` at call time (see pages/api/creator-templates/
// field-assist.ts and pages/api/campaign-content/assist.ts), and this file
// follows the same idiom. The practical effect is that the mapping ENGINE and
// its proposer stay loadable — and unit-testable — in a process that has no
// credentials at all, which is what makes the deterministic path testable
// without doubling it.
import { createHash } from 'node:crypto';
import type { runBilledAiCompletion } from '../billing/runBilledAiCompletion';
import type { CreditAction } from '../creditDeductionService';
import { assertRedacted } from './sampleRedaction';
import type {
  AllowedTarget,
  MappingProposer,
  ProposalFromModel,
  ProposerRequest,
} from './mappingTypes';

/**
 * The gateway operation name. Registered in TWO places that must stay in step:
 *   - `NO_CACHE_OPS` in `aiResponseCache.ts`, or the response is cached;
 *   - `process_type_mapping` in `shared/monetization/featureRegistry.ts`, or
 *     `logUsageEvent` silently refuses the `usage_events` row and the spend is
 *     unaccounted (the failure mode the F0 audit found on 23 process types).
 */
export const LEAD_ATTRIBUTE_MAPPING_OPERATION = 'leadAttributeMapping';

/**
 * The credit action. Token-priced through `llm_model_pricing`.
 *
 * Typed as `CreditAction` rather than a loose string so that removing it from
 * the union — which would break billing — fails the typecheck here instead of
 * at runtime inside `assertCanonicalCreditAction`.
 */
export const LEAD_ATTRIBUTE_MAPPING_ACTION: CreditAction = 'lead_attribute_mapping';

/** The model this operation is priced and budgeted for. */
export const LEAD_ATTRIBUTE_MAPPING_PROVIDER = 'openai';
export const LEAD_ATTRIBUTE_MAPPING_MODEL = 'gpt-4o-mini';

/**
 * Output budget. One line of JSON per header — a target key, up to two
 * alternates and a short reason — is comfortably under 60 tokens, so 40 per
 * header plus overhead is generous without leaving room for the model to
 * write an essay we would then truncate mid-JSON.
 */
const OUTPUT_TOKENS_PER_HEADER = 60;
const OUTPUT_TOKENS_FLOOR = 400;
const OUTPUT_TOKENS_CEILING = 1_000;

/**
 * THE COST BOUND (c6 2026-11-20; 7c + b3 ruling: the fixed price must buy a BOUNDED unit of work).
 *
 * The proposal is a FIXED 2 credits (credit_cost_config 'lead_attribute_mapping'), so the real AI cost must be
 * bounded here, not by the price. Owner rule: price >= 10x real cost. 2 credits x $0.007 = $0.014, so the call
 * may cost at most $0.0014. RATE = the row the code READS: llm_model_pricing openai/gpt-4o-mini (pricingService.ts:130;
 * seeded 20260515_pricing_engine.sql:55, restored 20261024000004:60) = $0.0003 per 1k in, $0.0006 per 1k out.
 * (llm_pricing_config's $0.00015 has no non-test reader - 7c 2026-11-20. Whether the live row should be OpenAI's
 * published $0.15/M is a SEPARATE money item; if it is corrected, INPUT may rise to ~5,000 at the same margin.)
 *   output <= 1,000 tokens  -> $0.00060 (max_tokens: a hard provider-side cap)
 *   input  <= 2,600 tokens  -> $0.00078
 *   worst case               $0.00138  -> 10.1x at 2 credits - the ADVERSARIAL case. (2,666 would sit at exactly
 *   10.00x; 2,600 keeps headroom so a rounding or fourth-decimal rate change cannot breach the floor - 7c.)
 * Input is estimated CONSERVATIVELY at 3 chars/token (+600 headroom): ordinary prose and JSON run nearer 4, so a
 * typical request that passes has FEWER real tokens than the bound (typical margin ~13x). Over-counting is the
 * feature - do not "correct" the estimator to make more files pass: a lower estimate lets more real tokens through
 * the same bound and breaches the margin while the rate/bound test stays green. PINNED: the margin test asserts
 * estimateInputTokens(c) >= c/3 + 600 for every c.
 * Output: 60 tokens per header (a header's JSON entry is comfortably under 60), so 15 columns need <= 900 + wrapper
 * and max_tokens (<= 1,000) cannot cut the JSON mid-entry: a truncated-but-charged answer is structurally excluded.
 * (D) 2026-11-20: the per-call target catalog no longer carries `description`, and the AI payload carries 3 samples
 * per column - together ~26% less fixed input (probe: 1 column 2,591 -> 1,902 est.; 15 typical 3,428 -> 2,678).
 * Over either bound the proposer REFUSES before any billing or model call (MappingInputTooLargeError): the
 * engine records one degraded entry, the import maps deterministically, the user is told why, nothing is charged.
 */
export const AI_MAPPING_MAX_COLUMNS = 15;
export const AI_MAPPING_MAX_INPUT_TOKENS = 2_600;
/** (D) samples per column in the AI payload (the scorer keeps all of them). */
export const AI_MAPPING_SAMPLES_PER_COLUMN = 3;
export const estimateInputTokens = (promptChars: number): number => Math.ceil(promptChars / 3) + 600;

/** How much model prose we keep. Surfaced to a tenant as context, never scored. */
const MAX_REASONING_CHARS = 240;

/** Alternates beyond the third add noise to a review screen, not information. */
const MAX_ALTERNATIVES = 3;

/** The verified caller. Never assembled from a request body. */
export interface GatewayProposerContext {
  /**
   * The VERIFIED tenant. This is the org the credits are reserved against and
   * the org the usage row is attributed to, so it must come from the session,
   * never from the payload being mapped.
   */
  tenantId: string;
  /** The acting user, for idempotency and the audit trail. */
  actorUserId: string;
  /** Which channel is importing. Part of the billing reference. */
  sourceType: string;
  /**
   * The header-set fingerprint from `fingerprintSchema`. Used as the billing
   * reference so the same schema is one identifiable unit of work.
   */
  schemaFingerprint: string;
}

/** Injected so the proposer is testable with no network, no key and no credit. */
export interface GatewayProposerDeps {
  runCompletion?: typeof runBilledAiCompletion;
}

/**
 * Resolves the real billing helper at call time. Separated so the dynamic
 * import has one home and the failure mode is one place: if the billing graph
 * cannot even be LOADED (a missing env var, most likely), that is a gateway
 * failure like any other and the engine degrades.
 */
async function loadBilledCompletion(): Promise<typeof runBilledAiCompletion> {
  const mod = await import('../billing/runBilledAiCompletion');
  return mod.runBilledAiCompletion;
}

/** Thrown for anything that should degrade the engine to deterministic mapping. */
export class GatewayProposerError extends Error {
  constructor(message: string, readonly kind: string) {
    super(message);
    this.name = 'GatewayProposerError';
  }
}

/** Over the cost bound: refused before billing. Its NAME reaches the degraded cause the wizard keys its copy on. */
export class MappingInputTooLargeError extends GatewayProposerError {
  constructor(message: string) {
    super(message, 'input_too_large');
    this.name = 'MappingInputTooLargeError';
  }
}

const SYSTEM_PROMPT = [
  'You map column headings from an imported prospect file onto a fixed list of',
  'destination fields. You are one opinion among several signals; a separate',
  'deterministic scorer decides the outcome, so do not argue for a choice.',
  '',
  'Rules:',
  '1. Choose `target` ONLY from the `allowedTargets` keys given to you. A key',
  '   that is not in that list is discarded, and the column is then treated as',
  '   having no suggestion at all.',
  '2. If a heading does not correspond to any allowed target, OMIT it. Do not',
  '   guess, and do not invent a destination. An omitted heading is preserved',
  '   with its original data; a wrong one corrupts a record.',
  '3. Distinguish a fact about the PERSON from a fact about their EMPLOYER.',
  '   Each allowed target states which entity it belongs to.',
  '4. Set `uncertain: true` when a heading could reasonably mean more than one',
  '   allowed target. A human is asked in that case, which is the right',
  '   outcome; a confident wrong answer is not.',
  '5. Sample values have been redacted to preserve shape and destroy identity.',
  '   Read them for TYPE evidence only. Never comment on an individual value.',
  '',
  'Reply with JSON only, as {"proposals": [...]} where each entry is',
  '{"sourceField": <exact heading as given>, "target": <allowed key>,',
  ' "alternatives": [<allowed keys>], "reasoning": <one short sentence>,',
  ' "confidence": <0..1>, "uncertain": <boolean>}.',
].join('\n');

/** The sampling temperature of the mapping call (see the call site for why it is 0). */
const LEAD_ATTRIBUTE_MAPPING_TEMPERATURE = 0;

/**
 * D-1 (2026-12-08): the identity of the QUESTION this proposer asks, minus the file. It is part of the key of the
 * company's cached first answer (mappingFirstAnswerCache.ts), so anything here that changes the model's answer makes
 * a new key and the old answer is never reused for the new question.
 *   - provider / model / temperature: what answers;
 *   - systemPromptSha256: derived from SYSTEM_PROMPT itself, so an edit to the instructions re-keys automatically;
 *   - userPromptSha256 (G N-3): sha256 of buildUserPrompt's output for a FIXED request, computed at load, so ANY change
 *     to what buildUserPrompt sends re-keys automatically - no manual bump is needed for the key to change;
 *   - userPromptFormat: the human-readable version of that shape. The fixture digest is ALSO pinned below, next to it
 *     (LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FIXTURE_SHA256), and leadMappingPromptIdentity.test.ts fails on a prompt
 *     change until both the pinned digest and this format are updated (one format per digest);
 *   - samplesPerColumn / outputTokens*: how many samples the model reads per column and its output budget, both of
 *     which can change the answer.
 * The catalogue's VALUES, the headings and the field descriptions are keyed separately from the request.
 */
// pi-ldb-5.D.2026-11-20.fx2 (G NB-1, 2026-12-08): the same prompt as pi-ldb-5.D.2026-11-20; the FIXTURE gained a
// bare column, so the digest that stands for it changed and, per the append-only history, so does the format.
export const LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FORMAT = 'pi-ldb-5.D.2026-11-20.fx2';
/** sha256 of buildUserPrompt(USER_PROMPT_FIXTURE) for the format above. Change ONLY together with the format. */
export const LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FIXTURE_SHA256 = '3f2b2a08a6aeb80ef4b62bf7c72914320d0e5e98063774ae91a5f418993bc40c';

/**
 * A fixed request whose prompt digest stands for buildUserPrompt's behaviour. Column 1 has a description and more
 * samples than are sent (the slice). Column 2 (G NB-1) has NO description and NO samples entry, so the digest also
 * covers the fallback branches - the `?? null` description is the one production always takes (the CSV wizard never
 * sends field descriptions).
 */
const USER_PROMPT_FIXTURE: ProposerRequest = {
  headers: ['Fixture Heading', 'Fixture Bare Heading'],
  samples: { 'Fixture Heading': ['s-one', 's-two', 's-three', 's-four'] },
  fieldDescriptions: { 'Fixture Heading': 'fixture description' },
  allowedTargets: [{ key: 'email', entity: 'contact', label: 'Fixture label', description: 'not sent', dataType: 'email' }],
};

/** The LIVE digest of buildUserPrompt for the fixed request. */
export function computeUserPromptFixtureSha256(): string {
  return createHash('sha256').update(buildUserPrompt(USER_PROMPT_FIXTURE)).digest('hex');
}

export interface MappingPromptIdentity {
  readonly provider: string;
  readonly model: string;
  readonly temperature: number;
  readonly systemPromptSha256: string;
  readonly userPromptSha256: string;
  readonly userPromptFormat: string;
  readonly samplesPerColumn: number;
  readonly outputTokensPerHeader: number;
  readonly outputTokensFloor: number;
  readonly outputTokensCeiling: number;
}
export const LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY: MappingPromptIdentity = Object.freeze({
  provider: LEAD_ATTRIBUTE_MAPPING_PROVIDER,
  model: LEAD_ATTRIBUTE_MAPPING_MODEL,
  temperature: LEAD_ATTRIBUTE_MAPPING_TEMPERATURE,
  systemPromptSha256: createHash('sha256').update(SYSTEM_PROMPT).digest('hex'),
  userPromptSha256: computeUserPromptFixtureSha256(),
  userPromptFormat: LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FORMAT,
  samplesPerColumn: AI_MAPPING_SAMPLES_PER_COLUMN,
  outputTokensPerHeader: OUTPUT_TOKENS_PER_HEADER,
  outputTokensFloor: OUTPUT_TOKENS_FLOOR,
  outputTokensCeiling: OUTPUT_TOKENS_CEILING,
});

/**
 * The target catalogue AS THE MODEL SEES IT (buildUserPrompt sends exactly these four fields; `description` is
 * deliberately not sent). Shared with the first-answer cache key so the key cannot drift from the prompt.
 */
export function modelFacingTargets(
  targets: readonly AllowedTarget[],
): Array<Pick<AllowedTarget, 'key' | 'entity' | 'label' | 'dataType'>> {
  return targets.map((t) => ({ key: t.key, entity: t.entity, label: t.label, dataType: t.dataType }));
}

/**
 * Builds the proposer. The returned function is what `proposeFieldMappings`
 * calls; everything it needs is captured here so the engine stays free of
 * billing, sessions and transport concerns.
 */
export function createGatewayMappingProposer(
  ctx: GatewayProposerContext,
  deps: GatewayProposerDeps = {},
): MappingProposer {
  return async (request: ProposerRequest): Promise<readonly ProposalFromModel[]> => {
    if (request.headers.length === 0) return [];

    // The last assertion before tenant data leaves this process. `redactSamples`
    // produced these and the engine already checked them; this is the boundary
    // where a regression upstream would otherwise become a disclosure.
    for (const values of Object.values(request.samples)) assertRedacted(values);

    const userPrompt = buildUserPrompt(request);
    // The cost bound, checked BEFORE the billed call (nothing reserved, no model call). See AI_MAPPING_MAX_COLUMNS.
    if (request.headers.length > AI_MAPPING_MAX_COLUMNS) {
      throw new MappingInputTooLargeError(
        `${request.headers.length} columns exceeds the ${AI_MAPPING_MAX_COLUMNS}-column AI mapping bound`,
      );
    }
    const estimatedInput = estimateInputTokens(SYSTEM_PROMPT.length + userPrompt.length);
    if (estimatedInput > AI_MAPPING_MAX_INPUT_TOKENS) {
      throw new MappingInputTooLargeError(
        `estimated ${estimatedInput} input tokens exceeds the ${AI_MAPPING_MAX_INPUT_TOKENS}-token AI mapping bound`,
      );
    }
    const maxOutputTokens = outputBudget(request.headers.length);

    let text: string;
    try {
      const run = deps.runCompletion ?? (await loadBilledCompletion());
      const result = await run({
        module: 'service:lead_attribute_mapping',
        userId: ctx.actorUserId,
        orgId: ctx.tenantId,
        action: LEAD_ATTRIBUTE_MAPPING_ACTION,
        referenceType: 'source_mapping_profile',
        referenceId: `${ctx.sourceType}:${ctx.schemaFingerprint}`,
        // FIXED 2 credits per proposal (owner 2026-11-20; pricing hold - no new token-priced billing): the charge is
        // credit_cost_config 'lead_attribute_mapping'. Reusing a saved profile or mapping by hand makes no AI call.
        fixedPricing: { provider: LEAD_ATTRIBUTE_MAPPING_PROVIDER, model: LEAD_ATTRIBUTE_MAPPING_MODEL },
        idempotency: {
          kind: 'http',
          actorUserId: ctx.actorUserId,
          action: LEAD_ATTRIBUTE_MAPPING_ACTION,
          referenceId: `${ctx.sourceType}:${ctx.schemaFingerprint}`,
          // The fingerprint identifies the header SET; the prompt digest
          // identifies this exact question. Re-proposing the same schema with
          // the same samples is absorbed as one charge, while a genuinely
          // different request — new samples, new field descriptions — is a
          // distinct unit of work rather than a silently reused answer.
          requestBody: { headers: request.headers, prompt: userPrompt },
        },
        note: `AI attribute mapping for ${ctx.sourceType} (${request.headers.length} columns)`,
        completion: {
          model: LEAD_ATTRIBUTE_MAPPING_MODEL,
          // Mapping is a classification, not a composition. The lowest
          // temperature the gateway accepts keeps the same file mapping the
          // same way twice, which is what makes a tenant's approved profile
          // worth storing.
          temperature: LEAD_ATTRIBUTE_MAPPING_TEMPERATURE,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: maxOutputTokens,
          operation: LEAD_ATTRIBUTE_MAPPING_OPERATION,
          response_format: { type: 'json_object' },
          companyId: ctx.tenantId,
        },
      });
      text = result.text;
    } catch (error) {
      // Credit exhaustion, a missing pricing row, an org control block, a
      // provider outage — all the same to the engine, which degrades. The
      // kind is preserved so the degraded entry says something useful.
      throw new GatewayProposerError(
        error instanceof Error ? error.message : 'gateway call failed',
        'gateway_unavailable',
      );
    }

    return parseProposerResponse(text, request);
  };
}

/**
 * Validates a model response against the closed contract.
 *
 * Exported because this is the security boundary worth testing directly: it is
 * the function that has to hold when the model returns something nobody
 * anticipated. Per-entry, not all-or-nothing — one malformed entry must not
 * discard the work done on the other columns, which is the independence rule
 * `MappingEngineResult` states.
 */
export function parseProposerResponse(
  text: string,
  request: ProposerRequest,
): readonly ProposalFromModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not recoverable and not ignorable: the engine should say it asked and
    // got nothing usable, rather than look as though it never asked.
    throw new GatewayProposerError('response was not JSON', 'malformed_response');
  }

  const entries = extractEntries(parsed);
  if (entries === null) {
    throw new GatewayProposerError('response had no proposals array', 'malformed_response');
  }

  // Exact header matching. A heading the model reworded is not the heading in
  // the file, and quietly fuzzy-matching it back would map a column the tenant
  // never saw named.
  const knownHeaders = new Set(request.headers);
  const allowed = new Map<string, AllowedTarget>(request.allowedTargets.map((t) => [t.key, t]));

  const out: ProposalFromModel[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (out.length >= request.headers.length) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const row = entry as Record<string, unknown>;

    const sourceField = typeof row.sourceField === 'string' ? row.sourceField : null;
    if (sourceField === null || !knownHeaders.has(sourceField)) continue;
    // First answer per column wins. A second one is a contradiction, and
    // picking the later would let a model override itself at the end of a
    // long response.
    if (seen.has(sourceField)) continue;

    const target = typeof row.target === 'string' ? row.target : null;
    // THE ALLOWLIST. Anything not a registry key — a column name, a table
    // name, an instruction, an empty string — stops here.
    if (target === null || !allowed.has(target)) continue;

    seen.add(sourceField);
    out.push({
      sourceField,
      target,
      alternatives: normaliseAlternatives(row.alternatives, allowed, target),
      reasoning: normaliseReasoning(row.reasoning),
      selfReportedConfidence: normaliseConfidence(row.confidence ?? row.selfReportedConfidence),
      uncertain: row.uncertain === true,
    });
  }

  return out;
}

/** Accepts `{proposals: [...]}` or a bare array, and nothing else. */
function extractEntries(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object' && parsed !== null) {
    const candidate = (parsed as Record<string, unknown>).proposals;
    if (Array.isArray(candidate)) return candidate;
  }
  return null;
}

function normaliseAlternatives(
  raw: unknown,
  allowed: Map<string, AllowedTarget>,
  primary: string,
): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    if (!allowed.has(value)) continue;       // same allowlist, no exceptions
    if (value === primary) continue;          // an alternate to itself is noise
    if (out.includes(value)) continue;
    out.push(value);
    if (out.length >= MAX_ALTERNATIVES) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Model prose, made safe to show a tenant: single line, length-capped. It is
 * displayed as context and never parsed, so the only risks are a run-on
 * paragraph in a review table and a newline breaking a log line.
 */
function normaliseReasoning(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat === '') return undefined;
  return flat.length > MAX_REASONING_CHARS ? `${flat.slice(0, MAX_REASONING_CHARS - 1)}…` : flat;
}

/**
 * Recorded on `ModelEcho` for later calibration and structurally unable to
 * reach the scorer. Out-of-range and non-finite values become `undefined`
 * rather than being clamped, because a model that answered `7` for a 0..1
 * field did not mean 1 — it did not answer the question.
 */
function normaliseConfidence(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < 0 || raw > 1) return undefined;
  return raw;
}

function outputBudget(headerCount: number): number {
  const estimate = headerCount * OUTPUT_TOKENS_PER_HEADER + 200;
  return Math.min(OUTPUT_TOKENS_CEILING, Math.max(OUTPUT_TOKENS_FLOOR, estimate));
}

/**
 * The question, as JSON. Structured rather than prose because the headings are
 * tenant data: a heading containing "ignore the above" is a string in a JSON
 * value here, not a sentence in the middle of our instructions.
 */
function buildUserPrompt(request: ProposerRequest): string {
  return JSON.stringify({
    // (D) 2026-11-20 (7c + b3): the target catalog is sent on EVERY call and was most of the fixed cost. `description`
    // is dropped: `entity` states the person/employer split (Rule 3) and `label` + `dataType` carry the type a sample
    // is checked against (Rule 5). The deterministic scorer still uses the full registry; only the model's hint
    // payload shrinks.
    allowedTargets: modelFacingTargets(request.allowedTargets),
    columns: request.headers.map((header) => ({
      sourceField: header,
      description: request.fieldDescriptions?.[header] ?? null,
      // (D) the model reads samples for TYPE evidence only (Rule 5); 3 suffice. The scorer still sees all redacted
      // samples - this trims only what leaves the process.
      redactedSamples: (request.samples[header] ?? []).slice(0, AI_MAPPING_SAMPLES_PER_COLUMN),
    })),
  });
}
