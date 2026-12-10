/**
 * G-FLOW N-1: member_cooldown is NOT a generic 503 "try again": a dedicated status (429 MEMBER_COOLING_DOWN) with the end
 * time, retryable false, and honest wording - for POST /extractions (describeSubmission) and the legacy start
 * (legacyStartAnswer). CONTROL: store_unreadable stays a 503 try-again.
 */
import { describeSubmission } from '../../services/automationControlPlane/executionLifecycle';
import { legacyStartAnswer } from '../../apiHandlers/salesNav/uiRoutes';

const UNTIL = '2026-12-08T10:00:00.000Z';
const cooling = { outcome: 'refused', reason: 'member_cooldown', retryable: false, until: UNTIL, cause: 'checkpoint' } as never;

describe('member_cooldown answers', () => {
  it('POST /extractions: 429 MEMBER_COOLING_DOWN, until, retryable false, a security-check message (not "try again")', () => {
    const out = describeSubmission(cooling);
    expect(out.status).toBe(429);
    expect(out.body).toMatchObject({ error: 'MEMBER_COOLING_DOWN', until: UNTIL, cause: 'checkpoint', retryable: false });
    const text = JSON.stringify(out.body);
    expect(text).toContain('security check');
    expect(text).not.toMatch(/try again in a moment/i);
  });
  it('legacy start: 429 MEMBER_COOLING_DOWN with until', () => {
    expect(legacyStartAnswer(cooling, 'https://www.linkedin.com/sales/lists/people/1'))
      .toEqual({ status: 429, body: { error: 'MEMBER_COOLING_DOWN', until: UNTIL, retryable: false } });
  });
  it('CONTROL: store_unreadable stays a retryable 503', () => {
    const out = describeSubmission({ outcome: 'refused', reason: 'store_unreadable', retryable: true } as never);
    expect(out.status).toBe(503);
  });
});
