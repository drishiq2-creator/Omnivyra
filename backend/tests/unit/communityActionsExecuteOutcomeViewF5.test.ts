/**
 * Review F-5 (hook side): the inbox hook rendered every non-2xx execute answer
 * as "Execution failed". describeExecuteResponse is the hook's mapping (pure);
 * the source pin proves the hook routes its answer through it.
 */
import { readFileSync } from 'fs';
import { describeExecuteResponse, OUTCOME_UNKNOWN_MESSAGE } from '../../../components/community-ai/executeOutcome';

describe('F-5: execute answer -> inbox state', () => {
  it('202 EXECUTION_OUTCOME_UNKNOWN -> outcome_unknown (do not resend), presented status kept', () => {
    const view = describeExecuteResponse(true, { error: 'EXECUTION_OUTCOME_UNKNOWN', status: 'sent_unverified', retryable: false });
    expect(view).toEqual({ kind: 'outcome_unknown', status: 'sent_unverified', message: OUTCOME_UNKNOWN_MESSAGE });
    expect(OUTCOME_UNKNOWN_MESSAGE).toMatch(/do not resend/i);
  });

  it('500 EXECUTION_OUTCOME_UNKNOWN (throw after the send boundary) -> outcome_unknown, not an error', () => {
    expect(describeExecuteResponse(false, { error: 'EXECUTION_OUTCOME_UNKNOWN', retryable: false }).kind).toBe('outcome_unknown');
  });

  it('409 DISPATCH_OUTCOME_UNKNOWN (an earlier claim expired unreported) -> outcome_unknown', () => {
    expect(describeExecuteResponse(false, { error: 'DISPATCH_OUTCOME_UNKNOWN', retryable: false }).kind).toBe('outcome_unknown');
  });

  it('review2 S1-9: 500 TERMINAL_WRITE_FAILED retryable:false (written after the send boundary) -> outcome_unknown (do not resend)', () => {
    expect(describeExecuteResponse(false, { error: 'TERMINAL_WRITE_FAILED', retryable: false, execution: { status: 'executed' } }))
      .toEqual({ kind: 'outcome_unknown', status: 'sent_unverified', message: OUTCOME_UNKNOWN_MESSAGE });
    // No retryable flag at all is not proof it is safe to resend either.
    expect(describeExecuteResponse(false, { error: 'TERMINAL_WRITE_FAILED' }).kind).toBe('outcome_unknown');
  });

  it('review2 S1-9 CONTROL: 503 TERMINAL_WRITE_FAILED sent:false retryable:true (before the send boundary) stays a retryable error', () => {
    expect(describeExecuteResponse(false, { error: 'TERMINAL_WRITE_FAILED', sent: false, retryable: true }))
      .toEqual({ kind: 'error', message: 'TERMINAL_WRITE_FAILED' });
  });

  it('CONTROL: a real failure stays an error with its code; a bare 400 stays "Execution failed"', () => {
    expect(describeExecuteResponse(false, { error: 'PLAYBOOK_VIOLATION' })).toEqual({ kind: 'error', message: 'PLAYBOOK_VIOLATION' });
    expect(describeExecuteResponse(false, null)).toEqual({ kind: 'error', message: 'Execution failed' });
  });

  it('CONTROL: success -> done with the answered status', () => {
    expect(describeExecuteResponse(true, { status: 'executed' })).toEqual({ kind: 'done', status: 'executed' });
  });

  it('the hook maps its execute answer through describeExecuteResponse (no inline "Execution failed" throw)', () => {
    const src = readFileSync('hooks/useCommunityActions.tsx', 'utf8');
    const handleExecute = src.slice(src.indexOf('const handleExecute'), src.indexOf('const handleApprove'));
    expect(handleExecute).toContain('describeExecuteResponse(response.ok, data)');
    expect(handleExecute).not.toMatch(/if \(!response\.ok\) \{\s*throw new Error\(data\?\.error \|\| 'Execution failed'\)/);
    expect(handleExecute).toMatch(/view\.kind === 'outcome_unknown'\) setErrorMessage\(view\.message\)/);
  });
});
