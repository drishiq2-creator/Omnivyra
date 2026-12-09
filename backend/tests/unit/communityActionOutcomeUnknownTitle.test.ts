/**
 * PL-202 follow-up - the "Outcome unknown" badge tooltip on /community-ai actions (components/CommunityActionsView.tsx).
 *
 * THE DEFECT: the tooltip interpolated `action.skip_reason`, which is null on a 'failed' row. PL-202 makes a failed
 * row carrying a provider message id outcome_unknown, so the badge appears on such rows and read
 * "Outcome unknown (null): ...". (A reaper-mislabelled failed row already did the same.)
 *
 * NOW: the text is built by outcomeUnknownTitle(), which never prints null/undefined.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { outcomeUnknownTitle } from '../../../components/community-ai/outcomeUnknownTitle';

describe('outcomeUnknownTitle', () => {
  it('failed row, no skip_reason, provider message id -> the provider-id reason, never "null"', () => {
    const t = outcomeUnknownTitle({ skip_reason: null, execution_result: { platform_id: 'urn:li:message:1' } });
    expect(t).toBe('Outcome unknown: the provider returned a message id, so it may have been sent. Check the platform before acting again.');
    expect(t).not.toMatch(/null|undefined/);
  });

  it('... also when the id sits at execution_result.response.platform_id', () => {
    const t = outcomeUnknownTitle({ skip_reason: null, execution_result: { response: { platform_id: 'msg-9' } } });
    expect(t).toMatch(/provider returned a message id/);
  });

  it('CONTROL: a lost-response skip keeps the existing text with its reason', () => {
    expect(outcomeUnknownTitle({ skip_reason: 'OUTCOME_UNKNOWN', execution_result: null }))
      .toBe('Outcome unknown (OUTCOME_UNKNOWN): it may have been sent. Check the platform before acting again.');
  });

  it.each([
    [{ skip_reason: null, execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED' } }],
    [{ skip_reason: undefined, execution_result: undefined }],
    [{ skip_reason: '', execution_result: { platform_id: '' } }],
  ])('no reason and no provider id -> plain text without null/undefined/empty parens: %j', (action) => {
    const t = outcomeUnknownTitle(action as any);
    expect(t).toBe('Outcome unknown: it may have been sent. Check the platform before acting again.');
  });
});

describe('the component uses it (pin)', () => {
  const src = readFileSync(join(__dirname, '..', '..', '..', 'components', 'CommunityActionsView.tsx'), 'utf8');
  it('the badge title is outcomeUnknownTitle(action), and the raw skip_reason interpolation is gone', () => {
    expect(src).toMatch(/title=\{outcomeUnknownTitle\(action\)\}/);
    expect(src).not.toMatch(/Outcome unknown \(\$\{action\.skip_reason\}\)/);
  });
});
