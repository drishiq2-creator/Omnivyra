/**
 * D-1 G N-3 - the CSV first-answer cache key changes whenever the QUESTION changes, with no manual bump needed.
 *
 *   1. AUTOMATIC: the prompt identity carries the sha256 of buildUserPrompt's output for a FIXED request, computed at
 *      load. Any change to buildUserPrompt changes that digest, so the key changes on its own.
 *   2. FORCED BUMP: that digest is ALSO pinned next to LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FORMAT, and this test keeps
 *      the history of (format -> digest). A prompt change fails here until the pinned digest is updated AND the format
 *      is bumped with a new history line (one format per digest).
 *   3. The samples-per-column and the output token budget are part of the identity too (each changes the key).
 */
import {
  AI_MAPPING_SAMPLES_PER_COLUMN,
  LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY,
  LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FIXTURE_SHA256,
  LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FORMAT,
  computeUserPromptFixtureSha256,
} from '../../services/leadMapping/gatewayProposer';
import { deriveFirstAnswerKey } from '../../services/leadMapping/mappingFirstAnswerCache';
import type { AllowedTarget } from '../../services/leadMapping/mappingTypes';

/**
 * Every user-prompt format ever shipped, with the digest of buildUserPrompt(fixture) it produced. Append, never edit:
 * a prompt change needs a NEW format and a new line here.
 */
const PROMPT_FORMAT_HISTORY: Readonly<Record<string, string>> = {
  'pi-ldb-5.D.2026-11-20': 'dce190ffdd63aba3c782cc5e2394ef5755f70cc15f3e95d8753ae6e6f9efea63',
};

const TARGETS: AllowedTarget[] = [
  { key: 'email', entity: 'contact', label: 'Email address', description: 'd', dataType: 'email' },
  { key: 'companyName', entity: 'company', label: 'Company name', description: 'd', dataType: 'text' },
] as AllowedTarget[];
const REQUEST = { headers: ['Work Email', 'Employer'], allowedTargets: TARGETS };

describe('the prompt digest is automatic (no manual bump needed to re-key)', () => {
  it('the identity carries the LIVE digest of buildUserPrompt for the fixed request', () => {
    expect(computeUserPromptFixtureSha256()).toMatch(/^[0-9a-f]{64}$/);
    expect(LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY.userPromptSha256).toBe(computeUserPromptFixtureSha256());
  });

  it('a different prompt digest makes a different key (CONTROL: the same identity, the same key)', () => {
    const id = LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY;
    expect(deriveFirstAnswerKey(REQUEST, id)).toBe(deriveFirstAnswerKey(REQUEST, { ...id }));
    expect(deriveFirstAnswerKey(REQUEST, { ...id, userPromptSha256: '0'.repeat(64) })).not.toBe(deriveFirstAnswerKey(REQUEST, id));
  });

  it('the key for a fixed request is pinned: any change to the question (prompt code included) re-keys and fails here', () => {
    expect(deriveFirstAnswerKey(REQUEST)).toBe(PINNED_KEY);
  });
});

describe('a prompt change forces a format bump', () => {
  it('the live digest equals the pinned digest next to the format constant', () => {
    expect(computeUserPromptFixtureSha256()).toBe(LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FIXTURE_SHA256);
  });
  it('the current format is recorded in the history with exactly this digest (a changed digest needs a NEW format)', () => {
    expect(PROMPT_FORMAT_HISTORY[LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FORMAT]).toBe(LEAD_ATTRIBUTE_MAPPING_USER_PROMPT_FIXTURE_SHA256);
  });
  it('one format per digest (re-using an old format for a new digest is refused)', () => {
    const digests = Object.values(PROMPT_FORMAT_HISTORY);
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe('samples per column and the output budget are part of the identity', () => {
  const id = LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY;
  const base = deriveFirstAnswerKey(REQUEST, id);
  it('the identity carries them (the scenario)', () => {
    expect(id.samplesPerColumn).toBe(AI_MAPPING_SAMPLES_PER_COLUMN);
    expect(typeof id.outputTokensPerHeader).toBe('number');
    expect(typeof id.outputTokensFloor).toBe('number');
    expect(typeof id.outputTokensCeiling).toBe('number');
  });
  it.each([
    ['samplesPerColumn', { samplesPerColumn: id.samplesPerColumn + 1 }],
    ['outputTokensPerHeader', { outputTokensPerHeader: id.outputTokensPerHeader + 1 }],
    ['outputTokensFloor', { outputTokensFloor: id.outputTokensFloor + 1 }],
    ['outputTokensCeiling', { outputTokensCeiling: id.outputTokensCeiling + 1 }],
  ])('changing %s changes the key', (_n, change) => {
    expect(deriveFirstAnswerKey(REQUEST, { ...id, ...change })).not.toBe(base);
  });
});

/** The key REQUEST derives today. Update only together with a reviewed change to the question. */
const PINNED_KEY = 'v1:138df1b7fda9571dc34198e98792eb1b6cc333cec76aefbf7645ddd29211e7eb';
