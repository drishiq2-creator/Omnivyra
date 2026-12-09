/**
 * CSV GA §4 — AI mapping availability is reported with a SPECIFIC reason, never one blanket sentence.
 *
 * The production observation: "AI assistance was unavailable for this file, so nothing here was AI-assisted", with
 * no way to tell why. These tests pin:
 *   1. every typed failure the approved billed AI path can raise maps to its own reason (and an unidentified one is
 *      `unknown`, never guessed);
 *   2. the REAL gatewayProposer, observed, still throws (the engine still degrades deterministically) while the
 *      ORIGINAL error is classified before gatewayProposer re-wraps it as `gateway_unavailable`;
 *   3. the REAL runBilledAiCompletion turns a billing-idempotency replay (`already_confirmed`) into the exact
 *      message the classifier keys on — the code defect: re-checking or re-uploading the same file by the same user
 *      can never be AI-assisted again, and used to be reported as plain "unavailable".
 * Each positive has a control (a different error that must NOT get that reason).
 */
export {};

jest.mock('@/config', () => ({ config: {} }), { virtual: true });

// The real runBilledAiCompletion, with the orchestrator and gateway beneath it doubled.
let orchestratorAnswer: Record<string, unknown> = { status: 'executed', result: '{"proposals":[]}' };
jest.mock('../../services/aiGateway', () => ({ runCompletionWithOperation: jest.fn() }));
jest.mock('../../services/billing/aiGatewayBillingGuard', () => ({
  checkAiBillingGuard: jest.fn(async () => ({ allowed: true })),
  runWithCreditHandle: (_h: unknown, fn: () => unknown) => fn(),
}));
jest.mock('../../services/billing/billingIdempotencyService', () => ({ idempotencyReference: () => 'ref' }));
jest.mock('../../services/billing/enterpriseBillingOrchestrator', () => ({
  runBilledOperation: jest.fn(async () => ({
    result: orchestratorAnswer, operationId: 'op-1', correlationId: 'c-1', idempotencyKey: 'k-1',
  })),
}));

import {
  classifyAiMappingFailure,
  createObservedMappingProposer,
  deriveAiMappingStatus,
} from '../../services/leadMapping/aiMappingAvailability';
import { BillingRefusalError, runBilledAiCompletion } from '../../services/billing/runBilledAiCompletion';
import { MappingInputTooLargeError, GatewayProposerError, AI_MAPPING_MAX_COLUMNS } from '../../services/leadMapping/gatewayProposer';
import { allowedTargets } from '../../services/leadMapping/canonicalFieldRegistry';
import {
  AI_MAPPING_REASON_COPY,
  AI_MAPPING_UNAVAILABLE_REASONS,
} from '../../../shared/leadMapping/aiMappingStatus';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const ctx = { tenantId: ORG, actorUserId: '00000000-0000-4000-8000-0000000000c1', sourceType: 'csv', schemaFingerprint: 'f'.repeat(64) };
const request = (headers = ['Email']) => ({
  headers,
  samples: Object.fromEntries(headers.map((h) => [h, ['[email]']])),
  allowedTargets: allowedTargets(),
});
const withProps = (msg: string, props: Record<string, unknown>) => Object.assign(new Error(msg), props);

describe('classifyAiMappingFailure — one reason per typed signal', () => {
  const cases: Array<[string, unknown, string]> = [
    ['billing: insufficient credits', new BillingRefusalError('INSUFFICIENT_CREDITS', 'insufficient_credits'), 'insufficient_credits'],
    ['billing: no credit account', new BillingRefusalError('NO_CREDIT_ACCOUNT', 'no_credit_account'), 'no_credit_account'],
    ['billing: org control', new BillingRefusalError('ORG_CONTROL_BLOCKED', 'org_control_blocked'), 'org_control_blocked'],
    ['billing: not a member', new BillingRefusalError('ORG_SCOPE_VIOLATION', 'not_a_member'), 'not_a_member'],
    ['billing: price unresolved', new BillingRefusalError('PRICING_UNAVAILABLE', 'pricing_unavailable'), 'pricing_unavailable'],
    ['replay of a confirmed charge', new Error('[runBilledAiCompletion] orchestrator did not execute: status=already_confirmed'), 'already_requested'],
    ['replay of a released hold', new Error('[runBilledAiCompletion] orchestrator did not execute: status=already_released'), 'previous_attempt_failed'],
    ['orchestrator internal error', new Error('[runBilledAiCompletion] orchestrator did not execute: status=error'), 'unknown'],
    ['AI guard rate limit', withProps('AI rate limit exceeded', { name: 'AiGuardError', code: 'AI_RATE_LIMIT', status: 429 }), 'rate_limited'],
    ['AI guard size', withProps('Prompt too large', { name: 'AiGuardError', code: 'AI_PROMPT_TOO_LARGE', status: 413 }), 'blocked_by_policy'],
    ['cost estimator block', withProps('budget', { code: 'COST_BLOCKED' }), 'blocked_by_policy'],
    ['billing guard enforced', new Error('[aiGateway] BILLING_REQUIRED: operation "x" called without a credit handle.'), 'configuration'],
    ['provider 401', withProps('Incorrect API key provided', { status: 401 }), 'provider_auth'],
    ['provider 403', withProps('forbidden', { status: 403 }), 'provider_auth'],
    ['provider 429', withProps('Rate limit reached', { status: 429 }), 'provider_rate_limited'],
    ['provider 503', withProps('overloaded', { status: 503 }), 'provider_error'],
    ['transport timeout', withProps('openai request timed out after 30000ms', { code: 'ETIMEDOUT' }), 'provider_timeout'],
    ['network reset', withProps('socket hang up', { code: 'ECONNRESET' }), 'provider_error'],
    ['size refusal', new MappingInputTooLargeError('too wide'), 'input_too_large'],
    ['malformed model answer', new GatewayProposerError('response was not JSON', 'malformed_response'), 'malformed_response'],
    ['unidentified', new Error('something else'), 'unknown'],
    ['not even an error', 'string thrown', 'unknown'],
  ];
  it.each(cases)('%s', (_label, error, reason) => {
    expect(classifyAiMappingFailure(error)).toBe(reason);
  });

  it('CONTROL: an AiGuardError 429 is not a provider rate limit, and a provider 429 is not the platform guard', () => {
    expect(classifyAiMappingFailure(withProps('x', { name: 'AiGuardError', status: 429 }))).not.toBe('provider_rate_limited');
    expect(classifyAiMappingFailure(withProps('x', { status: 429 }))).not.toBe('rate_limited');
  });

  it('every reason has user copy, and no copy claims AI ran', () => {
    for (const r of AI_MAPPING_UNAVAILABLE_REASONS) {
      expect(typeof AI_MAPPING_REASON_COPY[r]).toBe('string');
      expect(AI_MAPPING_REASON_COPY[r]).not.toMatch(/AI-assisted these|were AI-assisted/i);
    }
  });
});

describe('the REAL runBilledAiCompletion produces the replay message the classifier keys on', () => {
  const args = () => ({
    module: 'service:lead_attribute_mapping', userId: ctx.actorUserId, orgId: ORG,
    action: 'lead_attribute_mapping' as const, referenceType: 'source_mapping_profile', referenceId: 'csv:x',
    fixedPricing: { provider: 'openai', model: 'gpt-4o-mini' },
    idempotency: { kind: 'http' as const, actorUserId: ctx.actorUserId, action: 'lead_attribute_mapping' as const, referenceId: 'csv:x', requestBody: {} },
    completion: { model: 'gpt-4o-mini', temperature: 0, messages: [{ role: 'user' as const, content: 'q' }], operation: 'leadAttributeMapping' },
  });

  it('already_confirmed (same user, same columns and samples, asked before) -> already_requested', async () => {
    orchestratorAnswer = { status: 'already_confirmed' };
    const err = await runBilledAiCompletion(args()).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(classifyAiMappingFailure(err)).toBe('already_requested');
  });

  it('insufficient credits arrives as a typed refusal -> insufficient_credits', async () => {
    orchestratorAnswer = { status: 'insufficient_credits', required: 2, available: 0 };
    const err = await runBilledAiCompletion(args()).catch((e) => e);
    expect(classifyAiMappingFailure(err)).toBe('insufficient_credits');
  });

  it('CONTROL: an executed call does not throw', async () => {
    orchestratorAnswer = { status: 'executed', result: '{"proposals":[]}' };
    await expect(runBilledAiCompletion(args())).resolves.toMatchObject({ text: '{"proposals":[]}' });
  });
});

describe('createObservedMappingProposer — the approved proposer, observed', () => {
  const logs: Array<Record<string, unknown>> = [];
  const log = (_l: string, p: Record<string, unknown>) => { logs.push(p); };
  beforeEach(() => { logs.length = 0; });

  it('classifies the ORIGINAL error although gatewayProposer re-wraps it, and still throws (engine degrades)', async () => {
    const billed = jest.fn(async () => { throw new BillingRefusalError('INSUFFICIENT_CREDITS', 'insufficient_credits'); });
    const { proposer, observed } = createObservedMappingProposer(ctx, { loadBilledCompletion: async () => billed as never, log });
    const thrown = await proposer(request()).catch((e) => e);
    // What the engine sees is unchanged: gatewayProposer's own wrapper.
    expect(thrown).toBeInstanceOf(GatewayProposerError);
    expect((thrown as GatewayProposerError).kind).toBe('gateway_unavailable');
    expect(observed()).toEqual({ invoked: true, succeeded: false, reason: 'insufficient_credits' });
    expect(billed).toHaveBeenCalledTimes(1);
    expect(logs[0]).toMatchObject({ reason: 'insufficient_credits', errorName: 'BillingRefusalError', errorCode: 'INSUFFICIENT_CREDITS', organizationId: ORG });
  });

  it('a billing graph that cannot even load is configuration, and the log carries bounded detail, never a sample', async () => {
    const { proposer, observed } = createObservedMappingProposer(ctx, {
      loadBilledCompletion: async () => { throw new Error('Invalid environment: OPENAI_API_KEY is required'); },
      log,
    });
    await expect(proposer(request())).rejects.toBeInstanceOf(GatewayProposerError);
    expect(observed().reason).toBe('configuration');
    expect(String(logs[0].detail)).toContain('OPENAI_API_KEY');
    expect(JSON.stringify(logs[0])).not.toContain('[email]');
  });

  it('over the cost bound: input_too_large, and NO billed call is made', async () => {
    const billed = jest.fn();
    const headers = Array.from({ length: AI_MAPPING_MAX_COLUMNS + 1 }, (_v, i) => `Col ${i}`);
    const { proposer, observed } = createObservedMappingProposer(ctx, { loadBilledCompletion: async () => billed as never, log });
    await expect(proposer(request(headers))).rejects.toBeInstanceOf(MappingInputTooLargeError);
    expect(observed().reason).toBe('input_too_large');
    expect(billed).not.toHaveBeenCalled();
  });

  it('a model answer that is not JSON: malformed_response (the billed call DID run)', async () => {
    const billed = jest.fn(async () => ({ text: 'not json' }));
    const { proposer, observed } = createObservedMappingProposer(ctx, { loadBilledCompletion: async () => billed as never, log });
    await expect(proposer(request())).rejects.toBeInstanceOf(GatewayProposerError);
    expect(observed().reason).toBe('malformed_response');
    expect(billed).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a good answer is observed as succeeded, with no reason and no log', async () => {
    const billed = jest.fn(async () => ({ text: JSON.stringify({ proposals: [{ sourceField: 'Email', target: 'email' }] }) }));
    const { proposer, observed } = createObservedMappingProposer(ctx, { loadBilledCompletion: async () => billed as never, log });
    const out = await proposer(request());
    expect(out).toHaveLength(1);
    expect(observed()).toEqual({ invoked: true, succeeded: true, reason: null });
    expect(logs).toHaveLength(0);
  });
});

describe('deriveAiMappingStatus — one authority', () => {
  const echo = { selfReportedConfidence: 0.9, reasoning: 'x' };
  it('an observed failure wins, with its reason and retryability', () => {
    expect(deriveAiMappingStatus({
      observed: { invoked: true, succeeded: false, reason: 'provider_timeout' },
      degraded: [{ sourceField: '*', cause: 'proposer_unavailable:GatewayProposerError' }],
      proposals: [{ model: null }],
    })).toEqual({ state: 'unavailable', reason: 'provider_timeout', retryable: true });
  });
  it('a whole-call degrade the observer did not see is unknown (size refusal excepted), never "assisted"', () => {
    expect(deriveAiMappingStatus({ observed: null, degraded: [{ sourceField: '*', cause: 'proposer_unavailable:GatewayProposerError' }], proposals: [{ model: echo }] }))
      .toEqual({ state: 'unavailable', reason: 'unknown', retryable: false });
    expect(deriveAiMappingStatus({ observed: null, degraded: [{ sourceField: '*', cause: 'proposer_unavailable:MappingInputTooLargeError' }], proposals: [] }).reason)
      .toBe('input_too_large');
  });
  it('model contribution -> assisted; reached but nothing usable -> no_suggestions; never asked -> not_requested', () => {
    expect(deriveAiMappingStatus({ observed: { invoked: true, succeeded: true, reason: null }, degraded: [], proposals: [{ model: echo }] }).state).toBe('assisted');
    expect(deriveAiMappingStatus({ observed: { invoked: true, succeeded: true, reason: null }, degraded: [], proposals: [{ model: null }] }).state).toBe('no_suggestions');
    expect(deriveAiMappingStatus({ observed: { invoked: false, succeeded: false, reason: null }, degraded: [], proposals: [{ model: null }] }).state).toBe('not_requested');
  });
});
