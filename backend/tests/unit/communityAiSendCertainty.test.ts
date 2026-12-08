/**
 * Workstream 5 (owner 11-28): the ONE send-certainty classification and the
 * ONE post-execute disposition shared by API fallback, scheduler, manual
 * execute, extension hand-out, RPA retry and the lease reaper.
 */
import {
  classifyResultCertainty,
  classifyPersistedCertainty,
  mayAutoResend,
} from '../../services/communityAiPersistedStatus';
import { postExecuteDisposition } from '../../services/communityAiActionLease';

const NOW = Date.parse('2026-11-28T12:00:00Z');

describe('classifyResultCertainty (in-memory executor result)', () => {
  it.each([
    [{ ok: true, status: 'executed' }, 'confirmed_sent'],
    [{ ok: true, status: 'sent_unverified' }, 'sent_unconfirmed'],
    [{ ok: true, status: 'dispatched' }, 'in_flight'],
    [{ ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN' }, 'outcome_unknown'],
    [{ ok: false, status: 'skipped', error: { code: 'OUTCOME_UNKNOWN' } }, 'outcome_unknown'],
    [{ ok: false, status: 'failed', error: 'LINKEDIN_RATE_LIMIT' }, 'confirmed_not_sent'],
    [{ ok: false, status: 'blocked', error: { code: 'PLAN_LIMIT_EXCEEDED' } }, 'confirmed_not_sent'],
    [{ ok: false, status: 'skipped', reason: 'HUMAN_APPROVAL_REQUIRED' }, 'confirmed_not_sent'],
    [{ ok: false, status: 'weird' }, 'outcome_unknown'],
    [null, 'outcome_unknown'],
  ])('%j -> %s', (result, expected) => {
    expect(classifyResultCertainty(result as any)).toBe(expected);
  });
});

describe('classifyPersistedCertainty (stored row)', () => {
  it.each([
    [{ status: 'executed' }, 'confirmed_sent'],
    [{ status: 'skipped', skip_reason: 'SENT_UNVERIFIED' }, 'sent_unconfirmed'],
    [{ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' }, 'outcome_unknown'],
    [{ status: 'skipped', skip_reason: 'CONTACT_SUPPRESSED' }, 'confirmed_not_sent'],
    [{ status: 'pending', dispatch_lease_id: null }, 'confirmed_not_sent'],
    [{ status: 'approved', dispatch_lease_id: null }, 'confirmed_not_sent'],
    [{ status: 'pending', dispatch_lease_id: 'l', dispatch_lease_expires_at: '2026-11-28T12:01:00Z' }, 'in_flight'],
    [{ status: 'pending', dispatch_lease_id: 'l', dispatch_lease_expires_at: '2026-11-28T11:59:00Z' }, 'outcome_unknown'],
    [{ status: 'approved', dispatch_lease_id: 'l', dispatch_lease_expires_at: null }, 'outcome_unknown'],
    // R2 legacy: what the old reaper wrote for a CLAIMED dispatch.
    [{ status: 'failed', execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED' } }, 'outcome_unknown'],
    [{ status: 'failed', execution_result: { source: 'lease_reaper', error_code: 'DISPATCH_LEASE_EXPIRED_IN_FLIGHT' } }, 'outcome_unknown'],
    // CONTROL: an ordinary failure is provably unsent.
    [{ status: 'failed', execution_result: { source: 'executor', error: 'LINKEDIN_RATE_LIMIT' } }, 'confirmed_not_sent'],
    [null, 'outcome_unknown'],
  ])('%j -> %s', (row, expected) => {
    expect(classifyPersistedCertainty(row as any, NOW)).toBe(expected);
  });
});

describe('PL-202: a failed row carrying a provider message id is outcome_unknown (never auto-resent)', () => {
  it('failed + execution_result.platform_id -> outcome_unknown, mayAutoResend false', () => {
    const row = { status: 'failed', execution_result: { source: 'executor', error: 'PERSIST_FAILED', platform_id: 'urn:li:message:123' } };
    expect(classifyPersistedCertainty(row as any, NOW)).toBe('outcome_unknown');
    expect(mayAutoResend(classifyPersistedCertainty(row as any, NOW))).toBe(false);
  });

  it('failed + execution_result.response.platform_id -> outcome_unknown', () => {
    const row = { status: 'failed', execution_result: { source: 'executor', error: 'X', response: { platform_id: 'msg-9' } } };
    expect(classifyPersistedCertainty(row as any, NOW)).toBe('outcome_unknown');
  });

  it('CONTROL: failed without any platform_id -> still confirmed_not_sent', () => {
    const row = { status: 'failed', execution_result: { source: 'executor', error: 'LINKEDIN_RATE_LIMIT', response: { status: 429 } } };
    expect(classifyPersistedCertainty(row as any, NOW)).toBe('confirmed_not_sent');
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['null', null],
    ['non-string', 123],
  ])('CONTROL: failed + platform_id %s -> confirmed_not_sent', (_label, pid) => {
    expect(classifyPersistedCertainty({ status: 'failed', execution_result: { source: 'executor', platform_id: pid } } as any, NOW)).toBe('confirmed_not_sent');
    expect(classifyPersistedCertainty({ status: 'failed', execution_result: { source: 'executor', response: { platform_id: pid } } } as any, NOW)).toBe('confirmed_not_sent');
  });
});

describe('G N-3 (PL-202 mirror): an in-memory failed result carrying a provider message id is outcome_unknown', () => {
  it('failed + platform_id -> outcome_unknown, mayAutoResend false', () => {
    const r = { ok: false, status: 'failed', error: 'EXECUTION_FAILED', platform_id: 'urn:li:message:123' };
    expect(classifyResultCertainty(r as any)).toBe('outcome_unknown');
    expect(mayAutoResend(classifyResultCertainty(r as any))).toBe(false);
  });

  it('failed + response.platform_id (runApiExecution keeps the connector reply under response) -> outcome_unknown', () => {
    const r = { ok: false, status: 'failed', error: 'X', response: { success: false, error: 'X', platform_id: 'msg-9' } };
    expect(classifyResultCertainty(r as any)).toBe('outcome_unknown');
  });

  it('CONTROL: failed with no platform_id -> still confirmed_not_sent', () => {
    expect(classifyResultCertainty({ ok: false, status: 'failed', error: 'LINKEDIN_RATE_LIMIT', response: { status: 429 } } as any)).toBe('confirmed_not_sent');
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['null', null],
    ['non-string', 123],
  ])('CONTROL: failed + platform_id %s -> confirmed_not_sent', (_label, pid) => {
    expect(classifyResultCertainty({ ok: false, status: 'failed', platform_id: pid } as any)).toBe('confirmed_not_sent');
    expect(classifyResultCertainty({ ok: false, status: 'failed', response: { platform_id: pid } } as any)).toBe('confirmed_not_sent');
  });

  it('CONTROL: a blocked / skipped result is not affected by a platform_id (only failed is)', () => {
    expect(classifyResultCertainty({ ok: false, status: 'blocked', platform_id: 'x' } as any)).toBe('confirmed_not_sent');
    expect(classifyResultCertainty({ ok: false, status: 'skipped', reason: 'HUMAN_APPROVAL_REQUIRED', platform_id: 'x' } as any)).toBe('confirmed_not_sent');
  });
});

describe('mayAutoResend: the single re-send rule', () => {
  it('only confirmed_not_sent may be re-attempted', () => {
    expect(mayAutoResend('confirmed_not_sent')).toBe(true);
    for (const c of ['confirmed_sent', 'sent_unconfirmed', 'outcome_unknown', 'in_flight'] as const) {
      expect(mayAutoResend(c)).toBe(false);
    }
  });
});

describe('postExecuteDisposition: what a lease holder does after executeAction', () => {
  it('throw after the send boundary -> quarantine', () => {
    expect(postExecuteDisposition({ threw: true, error: new Error('x\ny'), sendBoundaryReached: true }))
      .toEqual({ kind: 'quarantine', evidence: { error: 'EXECUTOR_THREW', message: 'x' } });
  });
  it('CONTROL: throw before the send boundary -> release (provably unsent)', () => {
    expect(postExecuteDisposition({ threw: true, error: new Error('x'), sendBoundaryReached: false })).toEqual({ kind: 'release' });
  });
  it('persist_error -> quarantine; deduplicated -> quarantine; terminal success -> release', () => {
    expect(postExecuteDisposition({ threw: false, result: { ok: true, status: 'executed', response: { persist_error: 'STATE_MISMATCH' } }, sendBoundaryReached: true }).kind).toBe('quarantine');
    expect(postExecuteDisposition({ threw: false, result: { ok: true, status: 'executed', deduplicated: true, prior_action_id: 'a0' }, sendBoundaryReached: true }))
      .toEqual({ kind: 'quarantine', evidence: { deduplicated: true, prior_action_id: 'a0', prior_status: 'executed' } });
    expect(postExecuteDisposition({ threw: false, result: { ok: true, status: 'executed' }, sendBoundaryReached: true })).toEqual({ kind: 'release' });
  });
});
