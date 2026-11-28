/**
 * ENTITLEMENT settlement sweep cron step (Agent C, register C-O6): ON by default (settle-only), strict off switch,
 * honours shouldRunCronJob, never throws, and its key is in ALWAYS_RUN_JOBS (else the never-written activity gate
 * would keep it from ever firing - memory rule).
 */
jest.mock('../../queue/standaloneRedisClient', () => ({ getInstrumentedStandaloneRedisClient: jest.fn(() => ({})) }));

import {
  runEntitlementSettlementCronStep,
  entitlementSettlementSweepDisabled,
  ENTITLEMENT_SETTLEMENT_JOB_KEY,
  ENTITLEMENT_SETTLEMENT_INTERVAL_MS,
} from '../../scheduler/entitlementSettlementCronJob';
import { ALWAYS_RUN_JOBS, getIntentGate } from '../../services/intentExecutionService';

const sweepResult = { ok: true, scanned: 2, consumed: 1, released: 1, held: 0, open: 0, errors: 0 };

describe('entitlementSettlementSweep cron step', () => {
  it('runs when due (default ON) and reports the sweep', async () => {
    const run = jest.fn(async () => sweepResult);
    const shouldRun = jest.fn(() => true);
    const out = await runEntitlementSettlementCronStep(0, { env: {}, shouldRun, run, nowMs: () => 1234, log: () => undefined });
    expect(out).toEqual({ ran: true, ok: true, lastRunMs: 1234, result: sweepResult });
    expect(shouldRun).toHaveBeenCalledWith(ENTITLEMENT_SETTLEMENT_JOB_KEY, ENTITLEMENT_SETTLEMENT_INTERVAL_MS, 0);
  });
  it('not due: nothing runs, lastRun unchanged', async () => {
    const run = jest.fn(async () => sweepResult);
    expect(await runEntitlementSettlementCronStep(77, { env: {}, shouldRun: () => false, run })).toEqual({ ran: false, reason: 'not_due', lastRunMs: 77 });
    expect(run).not.toHaveBeenCalled();
  });
  it.each([['true', true], ['TRUE', false], ['1', false], ['', false], [undefined, false]])('off switch %p -> disabled %p (strict)', (v, off) => {
    expect(entitlementSettlementSweepDisabled({ ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED: v as string | undefined })).toBe(off);
  });
  it('switched off: nothing runs', async () => {
    const run = jest.fn(async () => sweepResult);
    expect((await runEntitlementSettlementCronStep(0, { env: { ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED: 'true' }, shouldRun: () => true, run })).ran).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it('a throwing sweep or gate never throws out of the step', async () => {
    const out = await runEntitlementSettlementCronStep(0, { env: {}, shouldRun: () => true, run: async () => { throw new Error('boom'); }, nowMs: () => 5, log: () => undefined });
    expect(out).toEqual({ ran: true, ok: false, lastRunMs: 5, error: 'boom' });
    expect(await runEntitlementSettlementCronStep(3, { env: {}, shouldRun: () => { throw new Error('gate'); } })).toEqual({ ran: false, reason: 'not_due', lastRunMs: 3 });
  });
  it('its key is in ALWAYS_RUN_JOBS, so the intent gate admits it with no active company', () => {
    expect(ALWAYS_RUN_JOBS.has(ENTITLEMENT_SETTLEMENT_JOB_KEY)).toBe(true);
    expect(getIntentGate(ENTITLEMENT_SETTLEMENT_JOB_KEY)).toMatchObject({ allowed: true, reason: null });
  });
});
