/**
 * Agent D (2026-11-29) - SESSION-AVAILABILITY.md section 4: ONE availability read with SEPARATE fields.
 *   - stale, future or unparseable heartbeat data can never establish eligibility (per mode window);
 *   - membership AND company status are re-checked AT READ TIME: a revocation takes effect at the next read, with no
 *     new heartbeat; an unreadable membership is never "active";
 *   - unattended refuses a session whose signed token expires within 15 min (or whose expiry is unknown);
 *   - the product must be exactly 'salesnav' (from the signed token, as the heartbeat recorded it);
 *   - provider authentication is 'unknown' unless a run proved it; the heartbeat never does; it is reported, not a gate;
 *   - the Playwright entry composes A's worker-availability port (a double here) with the tenant session port.
 * The eligible baseline is asserted first (the scenario exists), then each refusal changes exactly one input.
 */
import {
  connectivityOf, eligibilityFor, readSessionAvailability, runProviderAuthReader, type SessionAvailabilityDeps,
} from '../../services/sessionAvailability/sessionAvailability';
import type { ExtensionMemberBindingPort } from '../../services/salesNav/memberBinding';
import { rowsTable, type Row } from '../helpers/controlTowerDoubles';

const ORG = 'org-av-a';
const ORG_B = 'org-av-b';
const U1 = 'user-av-1';
const U2 = 'user-av-2';
const M1 = 'ACoAAAavailMember001';
const M2 = 'ACoAAAavailMember002';
const NOW = new Date('2026-11-29T12:00:00.000Z');
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
/** PostgREST answers a `timestamp without time zone` with no zone designator */
const pg = (iso: string) => iso.replace('Z', '');
const inH = (h: number) => pg(new Date(NOW.getTime() + h * 3600_000).toISOString());

const row = (over: Row = {}): Row => ({
  user_id: U1, org_id: ORG, product: 'salesnav', last_seen: pg(ago(30)), expires_at: inH(12), ...over,
});
const bindings = (map: Record<string, string | null | 'unreadable'>): ExtensionMemberBindingPort => ({
  path: 'salesnav_member_bindings',
  memberFor: async (_org, userId) => (userId in map ? map[userId] : null),
  boundInCompany: async () => false,
  bind: async () => ({ reason: 'store_unreadable' }) as never,
});
const ACTIVE = async () => ({ ok: true as const });
function deps(rows: Row[], over: Partial<SessionAvailabilityDeps> = {}) {
  const ext = rowsTable(rows);
  const membership = jest.fn(over.membership ?? ACTIVE);
  const d: SessionAvailabilityDeps = {
    table: ext.table, now: () => NOW, binding: bindings({ [U1]: M1 }), providerAuth: async () => ({ state: 'unknown', observedAt: null, source: null }),
    rpaLoginDisabled: true, ...over, membership,
  };
  return { d, ext, membership };
}
const elig = (rows: Row[], mode: string, over: Partial<SessionAvailabilityDeps> = {}) =>
  eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode }, deps(rows, over).d);

describe('the eligible baseline (the scenario every refusal below changes by one input)', () => {
  it.each([['interactive'], ['unattended']])('%s: a fresh salesnav session of the bound user, active membership -> eligible', async (mode) => {
    expect(await elig([row()], mode)).toMatchObject({ eligible: true, userId: U1, session: { connectivity: 'online', membership: 'active' } });
  });
});

describe('stale heartbeat data cannot establish eligibility', () => {
  it('130 s old: unattended refuses (not_fresh_for_mode), interactive accepts (control)', async () => {
    expect(await elig([row({ last_seen: pg(ago(130)) })], 'unattended')).toEqual({ eligible: false, reason: 'not_fresh_for_mode', sessions: 1 });
    expect(await elig([row({ last_seen: pg(ago(130)) })], 'interactive')).toMatchObject({ eligible: true });
  });
  it('outside the 600 s window: nothing is read as live (no_live_session) in either mode', async () => {
    for (const mode of ['interactive', 'unattended']) {
      expect(await elig([row({ last_seen: pg(ago(601)) })], mode)).toEqual({ eligible: false, reason: 'no_live_session', sessions: 0 });
    }
  });
  it('a heartbeat in the FUTURE (beyond 5 s skew) or unparseable is unknown, never online', async () => {
    const future = pg(new Date(NOW.getTime() + 60_000).toISOString());
    expect(await elig([row({ last_seen: future })], 'interactive')).toMatchObject({ eligible: false, reason: 'not_fresh_for_mode' });
    expect(connectivityOf('not-a-date', 'interactive', NOW).state).toBe('unknown');
    expect(connectivityOf(null, 'interactive', NOW).state).toBe('unknown');
    expect(connectivityOf(new Date(NOW.getTime() + 4000).toISOString(), 'unattended', NOW).state).toBe('online');   // within skew
  });
  it('a stale heartbeat of the bound member never wins over "no session": the membership is not even asked', async () => {
    const { d, membership } = deps([row({ last_seen: pg(ago(300)) })]);
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'unattended' }, d)).toMatchObject({ eligible: false });
    expect(membership).not.toHaveBeenCalled();
  });
});

describe('revocation, membership and company changes take effect AT READ', () => {
  it('the SAME heartbeat row: active -> eligible; then the member is removed -> membership_revoked on the next read', async () => {
    let decision: any = { ok: true };
    const { d } = deps([row()], { membership: async () => decision });
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d)).toMatchObject({ eligible: true });
    decision = { ok: false, outcome: 'denied', reason: 'NOT_A_MEMBER' };
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d)).toEqual({ eligible: false, reason: 'membership_revoked', sessions: 1 });
  });
  it('a suspended company (denied by the company-status half of the rule) is revoked too', async () => {
    expect(await elig([row()], 'interactive', { membership: async () => ({ ok: false, outcome: 'denied', reason: 'COMPANY_SUSPENDED' }) as any }))
      .toMatchObject({ eligible: false, reason: 'membership_revoked' });
  });
  it('an unreadable membership (lookup error or a throw) is never active', async () => {
    expect(await elig([row()], 'interactive', { membership: async () => ({ ok: false, outcome: 'unavailable', reason: 'TENANT_LOOKUP_ERROR' }) as any }))
      .toMatchObject({ eligible: false, reason: 'membership_unknown' });
    expect(await elig([row()], 'interactive', { membership: async () => { throw new Error('down'); } }))
      .toMatchObject({ eligible: false, reason: 'membership_unknown' });
  });
  it('the check is for the heartbeating user in THIS company (the verified organization), never another', async () => {
    const { d, membership } = deps([row()]);
    await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d);
    expect(membership).toHaveBeenCalledWith(U1, ORG);
  });
  it('the fields stay separate: connectivity is still "online" while eligibility is refused for membership', async () => {
    const { d } = deps([row()], { membership: async () => ({ ok: false, outcome: 'denied', reason: 'NOT_A_MEMBER' }) as any });
    const all = await readSessionAvailability({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d);
    expect(Array.isArray(all) && all[0]).toMatchObject({
      engine: 'extension', connectivity: 'online', membership: 'revoked', providerIdentity: { memberId: M1, matches: true },
      eligibility: { eligible: false, reason: 'membership_revoked' },
    });
  });
});

describe('unattended refuses a session whose signed token expires within 15 minutes (register D-Q4)', () => {
  it('expires in 10 min: unattended token_expiring; interactive eligible (control)', async () => {
    const soon = pg(new Date(NOW.getTime() + 10 * 60_000).toISOString());
    expect(await elig([row({ expires_at: soon })], 'unattended')).toMatchObject({ eligible: false, reason: 'token_expiring' });
    expect(await elig([row({ expires_at: soon })], 'interactive')).toMatchObject({ eligible: true });
  });
  it('expires in 16 min: unattended eligible (the boundary is 15 min)', async () => {
    expect(await elig([row({ expires_at: pg(new Date(NOW.getTime() + 16 * 60_000).toISOString()) })], 'unattended')).toMatchObject({ eligible: true });
  });
  it('an unknown expiry is refused for unattended (fail closed)', async () => {
    expect(await elig([row({ expires_at: null })], 'unattended')).toMatchObject({ eligible: false, reason: 'token_expiry_unknown' });
  });
  it('an unknown mode is unattended (closed resolution)', async () => {
    const soon = pg(new Date(NOW.getTime() + 10 * 60_000).toISOString());
    expect(await elig([row({ expires_at: soon })], 'scheduled')).toMatchObject({ reason: 'token_expiring' });
    expect(await elig([row({ expires_at: soon })], undefined as never)).toMatchObject({ reason: 'token_expiring' });
  });
});

describe('product, identity, tenant', () => {
  it.each([['linkedin_engagement'], [null]])('a fresh %p session of the bound user is never the Sales Navigator package', async (product) => {
    expect(await elig([row({ product })], 'interactive')).toMatchObject({ eligible: false, reason: 'product_not_salesnav' });
  });
  it('a session bound to another member -> member_mismatch; an unreadable binding -> binding_unreadable', async () => {
    expect(await elig([row()], 'interactive', { binding: bindings({ [U1]: M2 }) })).toMatchObject({ eligible: false, reason: 'member_mismatch' });
    expect(await elig([row()], 'interactive', { binding: bindings({ [U1]: 'unreadable' }) })).toMatchObject({ eligible: false, reason: 'binding_unreadable' });
  });
  it('a second user bound to the SAME member is accepted (same member owner); the first non-eligible session does not hide it', async () => {
    const r = await elig([row({ user_id: U2, last_seen: pg(ago(10)) }), row()], 'interactive', { binding: bindings({ [U1]: M1, [U2]: M2 }) });
    expect(r).toMatchObject({ eligible: true, userId: U1 });
  });
  it('tenant isolation: the bound user\'s fresh session in ANOTHER company does not count', async () => {
    expect(await elig([row({ org_id: ORG_B })], 'interactive')).toEqual({ eligible: false, reason: 'no_live_session', sessions: 0 });
  });
  it('an unreadable store is presence_unreadable, never "no session"', async () => {
    const d = { ...deps([]).d, table: rowsTable([], { fail: true }).table };
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d)).toMatchObject({ eligible: false, reason: 'presence_unreadable' });
    expect(await readSessionAvailability({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d)).toBe('unreadable');
  });
  it('a truncated page with no eligible session is presence_unreadable (never a false member_mismatch)', async () => {
    const many = Array.from({ length: 501 }, (_, i) => row({ user_id: `other-${i}`, last_seen: pg(ago(20)) }));
    expect(await elig(many, 'interactive')).toMatchObject({ eligible: false, reason: 'presence_unreadable' });
  });
});

describe('P0-5: only the RUN USER\'s own session is eligible (D\'s production read)', () => {
  const ask = (rows: Row[], userId: string | null | undefined, over: Partial<SessionAvailabilityDeps> = {}) =>
    eligibilityFor({ organizationId: ORG, memberId: M1, userId, mode: 'interactive' }, deps(rows, over).d);
  const sameMember = bindings({ [U1]: M1, [U2]: M1 });
  it('CONTROL: user U1\'s own fresh session, bound to M1, for U1\'s run -> eligible', async () => {
    expect(await ask([row()], U1, { binding: sameMember })).toMatchObject({ eligible: true, userId: U1 });
  });
  it('user U2, bound to the SAME member, is the only live session for U1\'s run -> session_user_mismatch, U2 is never read', async () => {
    const d = deps([row({ user_id: U2 })], { binding: sameMember });
    // the scenario exists: U2's session IS eligible for U2's own run
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U2, mode: 'interactive' }, d.d)).toMatchObject({ eligible: true, userId: U2 });
    d.membership.mockClear();
    expect(await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'interactive' }, d.d))
      .toEqual({ eligible: false, reason: 'session_user_mismatch', sessions: 1 });
    expect(d.membership).not.toHaveBeenCalled();
  });
  it('the run user\'s OWN stale session is the reason reported over another user\'s fresh one (the actionable one)', async () => {
    const r = await eligibilityFor({ organizationId: ORG, memberId: M1, userId: U1, mode: 'unattended' },
      deps([row({ user_id: U2 }), row({ last_seen: pg(ago(300)) })], { binding: sameMember }).d);
    expect(r).toMatchObject({ eligible: false, reason: 'not_fresh_for_mode' });
  });
  it.each([[null], [undefined], ['']])('a missing run user (%p) -> run_user_unknown, nothing read', async (u) => {
    const ext = rowsTable([row()], { fail: true });         // a read would answer presence_unreadable
    expect(await ask([row()], u as never, { table: ext.table })).toEqual({ eligible: false, reason: 'run_user_unknown', sessions: 0 });
  });
  it('readSessionAvailability with no run user lists the sessions, none eligible (fail closed)', async () => {
    const all = await readSessionAvailability({ organizationId: ORG, memberId: M1, mode: 'interactive' }, deps([row()]).d);
    expect(Array.isArray(all) && all[0]).toMatchObject({ engine: 'extension', eligibility: { eligible: false, reason: 'run_user_unknown' } });
  });
  it('Playwright: the run user is passed to the tenant session port', async () => {
    const forMember = jest.fn(async () => ({ eligible: true as const, sessionRef: 'rpa-1' }));
    const { playwrightEligibilityFor } = await import('../../services/sessionAvailability/sessionAvailability');
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1, userId: U1 },
      { rpaLoginDisabled: false, worker: { available: async () => true }, sessions: { forMember } })).toEqual({ eligible: true });
    expect(forMember).toHaveBeenCalledWith({ organizationId: ORG, memberId: M1, userId: U1 });
  });
});

describe('provider authentication is unknown unless proven; the heartbeat never proves it', () => {
  const runs = (r: Row[]) => rowsTable(r);
  const auth = (r: Row[]) => runProviderAuthReader(runs(r).table, () => NOW)(ORG, M1);
  it('an eligible heartbeat with no run: providerAuth unknown (and still eligible: unknown is the normal state)', async () => {
    const r = await elig([row()], 'interactive', { providerAuth: undefined, table: ((n: string) => (n === 'extension_sessions' ? rowsTable([row()]).table(n) : runs([]).table(n))) as never });
    expect(r).toMatchObject({ eligible: true, session: { providerAuth: { state: 'unknown' } } });
  });
  it('a recent auth_expired report -> observed_logged_out (REPORTED, not a gate); a recent accepted page -> observed_authenticated', async () => {
    expect(await auth([{ organization_id: ORG, member_id: M1, status: 'auth_expired', pages_read: 3, last_activity_at: ago(60) }]))
      .toEqual({ state: 'observed_logged_out', observedAt: ago(60), source: 'auth_expired_report' });
    expect(await auth([{ organization_id: ORG, member_id: M1, status: 'running', pages_read: 2, last_activity_at: ago(60) }]))
      .toEqual({ state: 'observed_authenticated', observedAt: ago(60), source: 'page_accepted' });
    const logged = await elig([row()], 'interactive', { providerAuth: async () => ({ state: 'observed_logged_out', observedAt: ago(60), source: 'auth_expired_report' }) });
    expect(logged).toMatchObject({ eligible: true, session: { providerAuth: { state: 'observed_logged_out' } } });
  });
  it('an old observation, another member\'s run, or a run with no page is unknown', async () => {
    expect(await auth([{ organization_id: ORG, member_id: M1, status: 'running', pages_read: 2, last_activity_at: ago(4000) }])).toMatchObject({ state: 'unknown' });
    expect(await auth([{ organization_id: ORG, member_id: M2, status: 'running', pages_read: 2, last_activity_at: ago(60) }])).toMatchObject({ state: 'unknown' });
    expect(await auth([{ organization_id: ORG, member_id: M1, status: 'running', pages_read: 0, last_activity_at: ago(60) }])).toMatchObject({ state: 'unknown' });
  });
});

describe('readSessionAvailability composes the worker-availability port (A) for the Playwright entry', () => {
  const read = (over: Partial<SessionAvailabilityDeps>) =>
    readSessionAvailability({ organizationId: ORG, memberId: M1, userId: U1, mode: 'unattended' }, deps([row()], over).d);
  const rpaOf = async (over: Partial<SessionAvailabilityDeps>) => {
    const all = await read(over);
    return Array.isArray(all) ? all.find((e) => e.engine === 'rpa') : all;
  };
  const ELIGIBLE_SESSION = { forMember: async () => ({ eligible: true as const, sessionRef: 'rpa-1' }) };
  it('all three: worker available + tenant session for the member + RPA login allowed -> eligible; providerAuth unknown', async () => {
    expect(await rpaOf({ rpaLoginDisabled: false, worker: { available: async () => true }, sessions: ELIGIBLE_SESSION })).toMatchObject({
      connectivity: 'online', providerIdentity: { memberId: M1, matches: true }, providerAuth: { state: 'unknown' },
      eligibility: { eligible: true, reason: 'playwright_eligible' },
    });
  });
  it('the worker port is asked for THIS company and provider', async () => {
    const available = jest.fn(async () => true);
    await rpaOf({ rpaLoginDisabled: false, worker: { available }, sessions: ELIGIBLE_SESSION });
    expect(available).toHaveBeenCalledWith({ organizationId: ORG, provider: 'linkedin_sales_navigator' });
  });
  it('each missing input refuses with its own reason; the default worker port (A not landed) is unavailable', async () => {
    expect(await rpaOf({ rpaLoginDisabled: true, worker: { available: async () => true }, sessions: ELIGIBLE_SESSION })).toMatchObject({ eligibility: { reason: 'rpa_login_disabled' } });
    expect(await rpaOf({ rpaLoginDisabled: false, sessions: ELIGIBLE_SESSION })).toMatchObject({ connectivity: 'offline', eligibility: { reason: 'worker_unavailable' } });
    expect(await rpaOf({ rpaLoginDisabled: false, worker: { available: async () => 'unreadable' }, sessions: ELIGIBLE_SESSION })).toMatchObject({ connectivity: 'unreadable', eligibility: { reason: 'worker_unreadable' } });
    expect(await rpaOf({ rpaLoginDisabled: false, worker: { available: async () => { throw new Error('x'); } }, sessions: ELIGIBLE_SESSION })).toMatchObject({ eligibility: { reason: 'worker_unreadable' } });
    expect(await rpaOf({ rpaLoginDisabled: false, worker: { available: async () => true }, sessions: { forMember: async () => ({ eligible: false, reason: 'no_session' }) } }))
      .toMatchObject({ eligibility: { reason: 'session_no_session' }, providerIdentity: { matches: false } });
  });
  it('the extension entries come first, each with its own fields; the read lists the stale one as stale, not online', async () => {
    const all = await readSessionAvailability({ organizationId: ORG, memberId: M1, userId: U1, mode: 'unattended' },
      deps([row(), row({ user_id: U2, last_seen: pg(ago(300)) })], { binding: bindings({ [U1]: M1, [U2]: M1 }) }).d);
    expect(Array.isArray(all) && all.map((e) => [e.engine, e.userId, e.connectivity, e.eligibility.eligible])).toEqual([
      ['extension', U1, 'online', true], ['extension', U2, 'stale', false], ['rpa', null, 'offline', false],
    ]);
  });
});
