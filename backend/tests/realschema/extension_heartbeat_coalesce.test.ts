/**
 * Agent D (2026-11-29) - the coalesced heartbeat and the availability read on the REAL schema (baseline +
 * 20270315000030), through the PostgREST-builder translator, i.e. the exact builder calls extensionHeartbeat.ts and
 * sessionAvailability/heartbeatRows.ts issue:
 *   - a flood of heartbeats from cold instances (no shared memory) writes the row ONCE per window: the conditional
 *     UPDATE (`last_seen IS NULL OR last_seen < cutoff OR expires_at < token expiry`) is what holds it;
 *   - the row's expires_at records the signed token's expiry (CHECK valid_expiry holds);
 *   - the availability read over the real rows: stale data never eligible, a near-expiry token refused unattended.
 * `timestamp without time zone` is returned as PostgREST does (a zoneless string), not as a local-time Date.
 */
import { types } from 'pg';
import { db, seedTenants, ORG_A, ORG_B, inRollback } from './setup';
import { makeSupabaseModule } from './pgRestTranslator';
import { recordExtensionHeartbeat, type HeartbeatMemo } from '../../services/extensionHeartbeat';
import { readHeartbeatRows } from '../../services/sessionAvailability/heartbeatRows';
import { eligibilityFor } from '../../services/sessionAvailability/sessionAvailability';

types.setTypeParser(1114, (s: string) => s);       // timestamp WITHOUT time zone: the raw wall time, like PostgREST

const U1 = '00000000-0000-4000-8000-0000000d0e01';
const U2 = '00000000-0000-4000-8000-0000000d0e02';
const M1 = 'ACoAAArealschemaMem01';
const sb = makeSupabaseModule(() => db, 'hbco').supabase;
const table = (n: string) => sb.from(n);
const fresh = (): HeartbeatMemo => ({ writes: new Map(), orgInserts: new Map() });
const session = (over: Record<string, unknown> = {}) => ({ userId: U1, orgId: ORG_A, product: 'salesnav', expiresAt: Date.now() + 12 * 3600_000, ...over });
/** a zoneless UTC wall time -> epoch ms */
const wall = (s: string) => Date.parse(`${String(s).replace(' ', 'T')}Z`);
const snRow = async (user = U1, org = ORG_A) => (await db.query(
  `SELECT last_seen, expires_at, updated_at, product, session_token FROM public.extension_sessions WHERE user_id = $1 AND org_id = $2 AND product = 'salesnav'`,
  [user, org])).rows;

describe('heartbeat coalescing on the real schema', () => {
  it('50 cold-instance heartbeats inside the window: one row, written once; after the window it is written again', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    const s = session();
    expect(await recordExtensionHeartbeat(s, { table, now: () => t0, memo: fresh() })).toBe('inserted');
    const first = await snRow();
    expect(first).toHaveLength(1);
    const outs: string[] = [];
    for (let i = 1; i <= 50; i++) outs.push(await recordExtensionHeartbeat(s, { table, now: () => new Date(t0.getTime() + i * 400), memo: fresh() }));
    expect(outs.every((o) => o === 'coalesced')).toBe(true);
    const after = await snRow();
    expect(after).toHaveLength(1);
    expect(after[0].last_seen).toBe(first[0].last_seen);                // the conditional UPDATE matched nothing
    // CONTROL: 31 s later a cold instance writes
    const t31 = new Date(t0.getTime() + 31_000);
    expect(await recordExtensionHeartbeat(s, { table, now: () => t31, memo: fresh() })).toBe('updated');
    expect(wall((await snRow())[0].last_seen)).toBe(t31.getTime());
  }));
  it('expires_at records the signed token expiry; a later token moves it inside the window, an earlier one never does', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    const e1 = t0.getTime() + 2 * 3600_000;
    await recordExtensionHeartbeat(session({ expiresAt: e1 }), { table, now: () => t0, memo: fresh() });
    expect(wall((await snRow())[0].expires_at)).toBe(e1);
    expect(await recordExtensionHeartbeat(session({ expiresAt: e1 - 3600_000 }), { table, now: () => new Date(t0.getTime() + 1000), memo: fresh() })).toBe('coalesced');
    expect(wall((await snRow())[0].expires_at)).toBe(e1);
    expect(await recordExtensionHeartbeat(session({ expiresAt: e1 + 3600_000 }), { table, now: () => new Date(t0.getTime() + 2000), memo: fresh() })).toBe('updated');
    expect(wall((await snRow())[0].expires_at)).toBe(e1 + 3600_000);
  }));
  it('one row per (user, org, product); another company and another product are separate rows', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    await recordExtensionHeartbeat(session(), { table, now: () => t0, memo: fresh() });
    await recordExtensionHeartbeat(session({ product: 'linkedin_engagement' }), { table, now: () => t0, memo: fresh() });
    await recordExtensionHeartbeat(session({ orgId: ORG_B }), { table, now: () => t0, memo: fresh() });
    const { rows } = await db.query(`SELECT org_id, product FROM public.extension_sessions WHERE user_id = $1 ORDER BY org_id, product`, [U1]);
    expect(rows).toEqual([
      { org_id: ORG_A, product: 'linkedin_engagement' }, { org_id: ORG_A, product: 'salesnav' }, { org_id: ORG_B, product: 'salesnav' },
    ]);
  }));
});

describe('the availability read over real rows', () => {
  const binding = { path: 'salesnav_member_bindings' as const, memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never };
  const deps = (now: Date) => ({ table, now: () => now, binding, membership: async () => ({ ok: true as const }), rpaLoginDisabled: true });
  it('a heartbeat just written is eligible unattended; the same row 3 minutes later is not (stale), interactive still is', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    await recordExtensionHeartbeat(session(), { table, now: () => t0, memo: fresh() });
    const page = await readHeartbeatRows({ organizationId: ORG_A, sinceIso: new Date(t0.getTime() - 600_000).toISOString(), product: 'salesnav' }, table);
    expect(page !== 'unreadable' && page.rows.map((r) => r.userId)).toEqual([U1]);
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'unattended' }, deps(new Date(t0.getTime() + 5000)))).toMatchObject({ eligible: true, userId: U1 });
    const later = new Date(t0.getTime() + 180_000);
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'unattended' }, deps(later))).toMatchObject({ eligible: false, reason: 'not_fresh_for_mode' });
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'interactive' }, deps(later))).toMatchObject({ eligible: true });
  }));
  it('a token expiring in 10 minutes is refused unattended (control: interactive accepts the same row)', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    await recordExtensionHeartbeat(session({ expiresAt: t0.getTime() + 10 * 60_000 }), { table, now: () => t0, memo: fresh() });
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'unattended' }, deps(t0))).toMatchObject({ eligible: false, reason: 'token_expiring' });
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'interactive' }, deps(t0))).toMatchObject({ eligible: true });
  }));
  it('another company\'s fresh row never counts (tenant isolation)', () => inRollback(async () => {
    await seedTenants();
    const t0 = new Date();
    await recordExtensionHeartbeat(session({ orgId: ORG_B, userId: U2 }), { table, now: () => t0, memo: fresh() });
    expect(await eligibilityFor({ organizationId: ORG_A, memberId: M1, userId: U1, mode: 'interactive' }, deps(t0))).toEqual({ eligible: false, reason: 'no_live_session', sessions: 0 });
  }));
});
