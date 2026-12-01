/**
 * Workstream D - the Sales Navigator execution policy (automationControlPlane/governanceExecutionPolicy.ts) as an
 * input to the REAL evaluateEngineEligibility. Gates are passed OPEN here (unit only); every other port is stubbed.
 * Each closed case is paired with a control that differs only in the policy (or only in the heartbeat).
 */
import {
  resolveSalesNavExecutionPolicy, UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS, unattendedPresence, withSalesNavExecutionPolicy,
} from '../../services/automationControlPlane/governanceExecutionPolicy';
import { evaluateEngineEligibility, type EngineSelectionDeps, type ExtensionPresence } from '../../services/automationControlPlane/salesNavEngineSelection';

const NOW = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: 'org-a', initiatedBy: 'user-a' };
const M1 = 'ACoAAAcpPolicy000001';
const OPEN = { allowed: true, reason: 'cleared' };
const gates = { extension: OPEN, rpa: OPEN };
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
const binding = { path: 'salesnav_member_bindings' as const, memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never };
const presenceOf = (sessions: unknown): ExtensionPresence & { liveSessions: jest.Mock } => ({ liveSessions: jest.fn(async () => sessions as never) });
const playwrightOk: Partial<EngineSelectionDeps> = {
  rpaLoginDisabled: false, worker: { available: async () => true }, sessions: { forMember: async () => ({ eligible: true, sessionRef: 's1' }) },
};
const playwrightNo: Partial<EngineSelectionDeps> = { rpaLoginDisabled: true };

async function choose(mode: unknown, sessions: unknown, pw: Partial<EngineSelectionDeps>) {
  const presence = presenceOf(sessions);
  // phase 3 (Agent B): the policy is an ARGUMENT of the selection (the request's mode); the stand-in extension
  // availability adapter applies the unattended rule itself, over the store's clock
  const base: EngineSelectionDeps = { binding: binding as never, presence, store: { now: () => NOW }, ...pw };
  return evaluateEngineEligibility(ctx, M1, gates, base, resolveSalesNavExecutionPolicy(mode).mode);
}

describe('mode resolution is closed (unknown -> the stricter unattended rule)', () => {
  it.each([undefined, null, '', 'scheduled', 'unattended', 'INTERACTIVE', ' interactive', 1])('%p -> unattended', (m) => {
    expect(resolveSalesNavExecutionPolicy(m)).toEqual({ mode: 'unattended' });
  });
  it('control: exactly "interactive" -> interactive', () => {
    expect(resolveSalesNavExecutionPolicy('interactive')).toEqual({ mode: 'interactive' });
  });
});

describe('unattended never routes to an extension that is not proven online', () => {
  const noHeartbeat = [{ userId: 'user-a', product: 'salesnav' }];
  const stale = [{ userId: 'user-a', product: 'salesnav', lastSeenAt: ago(UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS + 1) }];
  const fresh = [{ userId: 'user-a', product: 'salesnav', lastSeenAt: ago(30) }];
  const future = [{ userId: 'user-a', product: 'salesnav', lastSeenAt: ago(-60) }];
  const garbage = [{ userId: 'user-a', product: 'salesnav', lastSeenAt: 'yesterday' }];

  it.each([['no stated heartbeat', noHeartbeat], ['stale heartbeat (inside the 600 s interactive window)', stale], ['future heartbeat', future], ['unparseable heartbeat', garbage]])(
    'unattended + %s + Playwright ineligible -> customer intervention, never the extension', async (_n, s) => {
      const c = await choose('scheduled', s, playwrightNo);
      expect(c.engine).toBeNull();
      expect(c.reason).toBe('customer_intervention_required');
      expect(c.detail).toContain('extension:no_live_session');
    });

  it.each([['no stated heartbeat', noHeartbeat], ['stale heartbeat', stale]])('control: INTERACTIVE + %s -> the extension (the policy is what refused it)', async (_n, s) => {
    expect((await choose('interactive', s, playwrightNo)).engine).toBe('extension');
  });

  it('unattended + not online + Playwright ELIGIBLE -> Playwright', async () => {
    expect(await choose('unattended', stale, playwrightOk)).toMatchObject({ engine: 'rpa', reason: 'playwright_eligible' });
  });

  it('unattended + a fresh heartbeat -> the extension (control for the heartbeat rule)', async () => {
    expect(await choose('unattended', fresh, playwrightNo)).toMatchObject({ engine: 'extension', reason: 'extension_eligible' });
  });

  it('unattended + presence unreadable / throws -> not the extension; intervention when Playwright is ineligible', async () => {
    expect((await choose('unattended', 'unreadable', playwrightNo)).detail).toContain('extension:presence_unreadable');
    const throwing = { liveSessions: async () => { throw new Error('db'); } };
    expect(await unattendedPresence(throwing as never, () => NOW).liveSessions('org-a')).toBe('unreadable');
  });

  it('the policy never opens a closed gate: unattended + fresh heartbeat + extension gate CLOSED -> not the extension', async () => {
    const presence = presenceOf(fresh);
    const deps = withSalesNavExecutionPolicy({ mode: 'unattended' }, { binding: binding as never, presence, ...playwrightNo }, () => presence, () => NOW);
    const c = await evaluateEngineEligibility(ctx, M1, { extension: { allowed: false, reason: 'legal_not_cleared' }, rpa: OPEN }, deps);
    expect(c.engine).toBeNull();
    expect(c.detail).toContain('extension:legal_not_cleared');
  });

  it('interactive returns the deps object unchanged; unattended uses the default presence when none is given', async () => {
    const d: EngineSelectionDeps = { binding: binding as never };
    expect(withSalesNavExecutionPolicy({ mode: 'interactive' }, d, () => presenceOf([]))).toBe(d);
    const def = presenceOf(fresh);
    const u = withSalesNavExecutionPolicy({ mode: 'unattended' }, d, () => def, () => NOW);
    expect(await u.presence!.liveSessions('org-a')).toEqual([{ userId: 'user-a', product: 'salesnav' }]);
    expect(def.liveSessions).toHaveBeenCalledWith('org-a');
  });
});
