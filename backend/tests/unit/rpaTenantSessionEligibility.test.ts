/**
 * Workstream B - the Playwright TenantSessionEligibility implementation (rpaWorker/tenantSessionEligibility.ts) over
 * an in-memory rpa_sessions double whose eq filters APPLY, with envelopes sealed by the REAL store code under a
 * synthetic key ring. Synthetic only: no database, no browser, no real site, no real session.
 *
 * Every refusal is paired with a CONTROL that differs in one input and is eligible. The login block is lifted
 * (rpaLoginDisabled: false) in these tests only; the production constant is asserted to stay true and to make the
 * default instance ineligible whatever is stored.
 */
export {};

const mockConfig = { ENCRYPTION_KEY: 'e'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, any>;
const mockRows: Row[] = [];
const mockFail = { read: false };
const mockFrom = (table: string) => {
  const filters: Array<(r: Row) => boolean> = [];
  const run = () => {
    if (mockFail.read) return { data: null, error: { message: 'synthetic read failure' } };
    const hit = (table === 'rpa_sessions' ? mockRows : []).filter((r) => filters.every((f) => f(r)));
    return { data: hit[0] ? { ...hit[0] } : null, error: null };
  };
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    maybeSingle: () => Promise.resolve(run()),
  };
  return q;
};
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));

/* eslint-disable @typescript-eslint/no-var-requires */
const { rpaTenantSessionEligibility, RPA_TENANT_SESSION_ELIGIBILITY } = require('../../services/rpaWorker/tenantSessionEligibility');
const { sealRpaSession } = require('../../services/rpaWorker/rpaSessionStore');
const { RPA_LOGIN_DISABLED } = require('../../services/rpaWorker/rpaLoginBlock');
const { evaluateEngineEligibility } = require('../../services/automationControlPlane/salesNavEngineSelection');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG_A = '00000000-0000-0000-0000-00000000e0a1';
const ORG_B = '00000000-0000-0000-0000-00000000e0b2';
const M1 = 'ACoAAAeligibleMember01';
const M2 = 'ACoAAAeligibleMember02';
const USER_A = 'user-a';
const USER_B = 'user-b';
const STATE = { cookies: [{ name: 'synthetic', value: 'SYNTHETIC-ELIGIBILITY-VALUE', domain: '.example.invalid', path: '/' }], origins: [] };

function activeRow(org: string, member: string, over: Row = {}): Row {
  const { envelope, keyId } = sealRpaSession({ organizationId: org, platform: 'linkedin', providerAccountId: member, purpose: 'salesnav_read' }, STATE);
  return {
    organization_id: org, platform: 'linkedin', provider_account_id: member, session_state: 'active',
    encryption_key_id: keyId, expires_at: null, storage_state: envelope, bound_by_user_id: USER_A, ...over,
  };
}
const open = rpaTenantSessionEligibility({ rpaLoginDisabled: false });
const ask = (org: string, member: string, userId: string | null = USER_A) => open.forMember({ organizationId: org, memberId: member, userId });

beforeEach(() => { mockRows.length = 0; mockFail.read = false; });

describe('login disabled (owner #17): ineligible with an explicit reason', () => {
  it('C11: the hand-over block stays (RPA_LOGIN_DISABLED true) but the DEFAULT instance now reads: a server-sign-in session (salesnav_read) is eligible; an unscoped one is not', async () => {
    mockRows.push(activeRow(ORG_A, M1));
    expect(RPA_LOGIN_DISABLED).toBe(true);
    expect(await RPA_TENANT_SESSION_ELIGIBILITY.forMember({ organizationId: ORG_A, memberId: M1, userId: USER_A }))
      .toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` });
    // CONTROL: the block, when set, still answers login_disabled before any read
    expect(await rpaTenantSessionEligibility({ rpaLoginDisabled: true }).forMember({ organizationId: ORG_A, memberId: M1, userId: USER_A }))
      .toEqual({ eligible: false, reason: 'login_disabled', detail: 'rpa_login_disabled' });
    const { envelope, keyId } = sealRpaSession({ organizationId: ORG_A, platform: 'linkedin', providerAccountId: M1 }, STATE);
    mockRows[0] = { ...mockRows[0], storage_state: envelope, encryption_key_id: keyId };
    expect(await RPA_TENANT_SESSION_ELIGIBILITY.forMember({ organizationId: ORG_A, memberId: M1, userId: USER_A }))
      .toEqual({ eligible: false, reason: 'session_invalid', detail: 'purpose_mismatch' });
  });
  it('rpaLoginDisabled: true is checked before any read', async () => {
    mockFail.read = true;
    expect(await rpaTenantSessionEligibility({ rpaLoginDisabled: true }).forMember({ organizationId: ORG_A, memberId: M1 }))
      .toMatchObject({ eligible: false, reason: 'login_disabled' });
    expect(await ask(ORG_A, M1)).toMatchObject({ eligible: false, reason: 'unreadable' });
  });
});

describe('lifecycle and binding (block lifted in the test only)', () => {
  it('another tenant\'s session for the same member is not this tenant\'s', async () => {
    mockRows.push(activeRow(ORG_B, M1));
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'no_session', detail: 'not_found' });
    expect(await ask(ORG_B, M1)).toMatchObject({ eligible: true });
  });
  it('a ciphertext copied onto another tenant\'s row is session_invalid (binding_mismatch), not eligible', async () => {
    const theirs = activeRow(ORG_B, M1);
    mockRows.push({ ...theirs, organization_id: ORG_A });
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'session_invalid', detail: 'binding_mismatch' });
  });
  it('another member\'s session does not serve this member', async () => {
    mockRows.push(activeRow(ORG_A, M2));
    expect(await ask(ORG_A, M1)).toMatchObject({ eligible: false, reason: 'no_session' });
    expect(await ask(ORG_A, M2)).toMatchObject({ eligible: true });
  });
  it('expired -> session_invalid/expired; control: unexpired is eligible', async () => {
    mockRows.push(activeRow(ORG_A, M1, { expires_at: new Date(Date.now() - 60_000).toISOString() }));
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'session_invalid', detail: 'expired' });
    mockRows[0].expires_at = new Date(Date.now() + 3_600_000).toISOString();
    expect(await ask(ORG_A, M1)).toMatchObject({ eligible: true });
  });
  it.each([
    ['reauth_required', { session_state: 'reauth_required' }],
    ['revoked', { session_state: 'revoked' }],
  ])('non-active state %s -> session_invalid', async (_n, over) => {
    mockRows.push(activeRow(ORG_A, M1, over));
    expect(await ask(ORG_A, M1)).toMatchObject({ eligible: false, reason: 'session_invalid' });
  });
  it('an envelope sealed under a key the ring does not hold -> session_invalid/undecryptable', async () => {
    const row = activeRow(ORG_A, M1);
    mockConfig.ENCRYPTION_KEY = 'f'.repeat(64);
    try {
      mockRows.push(row);
      expect(await ask(ORG_A, M1)).toMatchObject({ eligible: false, reason: 'session_invalid', detail: 'undecryptable' });
    } finally {
      mockConfig.ENCRYPTION_KEY = 'e'.repeat(64);
    }
    expect(await ask(ORG_A, M1)).toMatchObject({ eligible: true });
  });
  it('a member id that is not canonical -> no_session/member_invalid (never a guessed lookup)', async () => {
    mockRows.push(activeRow(ORG_A, M1));
    expect(await ask(ORG_A, 'not-a-member')).toEqual({ eligible: false, reason: 'no_session', detail: 'member_invalid' });
    expect(await ask(ORG_A, `urn:li:fsd_profile:${M1}`)).toMatchObject({ eligible: true });
  });
  it('a read error is unreadable, never no_session', async () => {
    mockRows.push(activeRow(ORG_A, M1));
    mockFail.read = true;
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'unreadable', detail: 'read_failed' });
  });
});

describe("P0-5: only the RUN USER's own session is eligible (bound_by_user_id), never another user's for the same member", () => {
  it("CONTROL: the session user A bound, asked for user A's run -> eligible", async () => {
    mockRows.push(activeRow(ORG_A, M1));
    expect(await ask(ORG_A, M1, USER_A)).toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` });
  });
  it("the session user A bound, asked for user B's run (same org, same member) -> no_session/bound_by_other_user", async () => {
    mockRows.push(activeRow(ORG_A, M1));
    expect(await ask(ORG_A, M1, USER_B)).toEqual({ eligible: false, reason: 'no_session', detail: 'bound_by_other_user' });
  });
  it("a session whose binder is unknown (bound_by_user_id null) is nobody's -> bound_by_other_user (fail closed)", async () => {
    mockRows.push(activeRow(ORG_A, M1, { bound_by_user_id: null }));
    expect(await ask(ORG_A, M1, USER_A)).toEqual({ eligible: false, reason: 'no_session', detail: 'bound_by_other_user' });
  });
  it.each([[null], [undefined], [''], ['   ']])('a missing run user (%p) -> no_session/user_missing, before any read', async (user) => {
    mockRows.push(activeRow(ORG_A, M1));
    mockFail.read = true;                       // proves nothing is read: a read would answer 'unreadable'
    expect(await open.forMember({ organizationId: ORG_A, memberId: M1, userId: user as never }))
      .toEqual({ eligible: false, reason: 'no_session', detail: 'user_missing' });
  });
  it("through engine selection: user B's run never selects Playwright on user A's session; control: user A's run does", async () => {
    mockRows.push(activeRow(ORG_A, M1));
    const gates = { extension: { allowed: false, reason: 'legal_not_cleared' }, rpa: { allowed: true, reason: 'cleared' } };
    const deps = { rpaLoginDisabled: false, worker: { available: async () => true }, sessions: open };
    const b = await evaluateEngineEligibility({ organizationId: ORG_A, initiatedBy: USER_B }, M1, gates, deps);
    expect(b).toMatchObject({ engine: null, reason: 'customer_intervention_required' });
    expect(b.detail).toContain('playwright:session_no_session');
    expect(await evaluateEngineEligibility({ organizationId: ORG_A, initiatedBy: USER_A }, M1, gates, deps)).toMatchObject({ engine: 'rpa', reason: 'playwright_eligible' });
    expect((await evaluateEngineEligibility({ organizationId: ORG_A, initiatedBy: null }, M1, gates, deps)).engine).toBeNull();
  });
});

describe('through the Control Plane decision (the port as Agent A consumes it)', () => {
  const ctx = { organizationId: ORG_A, initiatedBy: 'user-a' };
  const gates = { extension: { allowed: false, reason: 'legal_not_cleared' }, rpa: { allowed: true, reason: 'cleared' } };
  it('C11: the default instance with the block set (test) -> intervention with playwright:rpa_login_disabled; CONTROL: the production default (block lifted) selects rpa for a server-sign-in session', async () => {
    mockRows.push(activeRow(ORG_A, M1));
    const r = await evaluateEngineEligibility(ctx, M1, gates, { rpaLoginDisabled: true, worker: { available: async () => true }, sessions: RPA_TENANT_SESSION_ELIGIBILITY });
    expect(r).toMatchObject({ engine: null, reason: 'customer_intervention_required' });
    expect(r.detail).toContain('playwright:rpa_login_disabled');
    expect(await evaluateEngineEligibility(ctx, M1, gates, { worker: { available: async () => true }, sessions: RPA_TENANT_SESSION_ELIGIBILITY }))
      .toMatchObject({ engine: 'rpa', reason: 'playwright_eligible' });
  });
  it('block lifted (test only): an eligible row selects rpa; an expired one is playwright:session_session_invalid', async () => {
    mockRows.push(activeRow(ORG_A, M1));
    const deps = { rpaLoginDisabled: false, worker: { available: async () => true }, sessions: open };
    expect(await evaluateEngineEligibility(ctx, M1, gates, deps)).toMatchObject({ engine: 'rpa', reason: 'playwright_eligible' });
    mockRows[0].expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await evaluateEngineEligibility(ctx, M1, gates, deps)).detail).toContain('playwright:session_session_invalid');
  });
});

describe('C1: only a session sealed for Sales Navigator READS is eligible (block lifted in the test only)', () => {
  it('a session sealed for LinkedIn ACTIONS -> session_invalid/purpose_mismatch; control: the same member sealed salesnav_read is eligible', async () => {
    const { envelope, keyId } = sealRpaSession({ organizationId: ORG_A, platform: 'linkedin', providerAccountId: M1, purpose: 'rpa_linkedin_action' }, STATE);
    mockRows.push({ ...activeRow(ORG_A, M1), storage_state: envelope, encryption_key_id: keyId });
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'session_invalid', detail: 'purpose_mismatch' });
    mockRows.length = 0;
    mockRows.push(activeRow(ORG_A, M1));
    expect(await ask(ORG_A, M1)).toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` });
  });
  it('an UNSCOPED (legacy-shape) seal is not eligible either', async () => {
    const { envelope, keyId } = sealRpaSession({ organizationId: ORG_A, platform: 'linkedin', providerAccountId: M1 }, STATE);
    mockRows.push({ ...activeRow(ORG_A, M1), storage_state: envelope, encryption_key_id: keyId });
    expect(await ask(ORG_A, M1)).toEqual({ eligible: false, reason: 'session_invalid', detail: 'purpose_mismatch' });
  });
});
