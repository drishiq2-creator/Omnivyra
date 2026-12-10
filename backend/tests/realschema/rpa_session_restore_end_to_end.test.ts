/**
 * Workstream B task 4 - encrypted persistence AND restoration end to end on REAL PostgreSQL (the replayed schema:
 * 20270315000010 rpa_sessions + 20270314000001 rpa_retry_queue as edited in this tree).
 *
 * The REAL store code (rpaSessionStore save / restore / fenced wipe, rpaSessionBinding, the shared key ring) and the
 * REAL Playwright eligibility (rpaWorker/tenantSessionEligibility) talk to the database through the PostgREST
 * translator (./pgRestTranslator); nothing is mocked but the config (a synthetic key ring) and the transport.
 *   - at rest: the row holds only the envelope (rpa_sessions_at_rest_chk accepts it), the key id is recorded, and no
 *     plaintext cookie value appears anywhere in the stored row;
 *   - restore: the exact state comes back for exactly (organization, platform, account); a ciphertext copied onto
 *     another tenant's row is refused (binding_mismatch); a ring without the sealing key is refused (undecryptable);
 *   - lifecycle: eligibility answers eligible -> expired -> session_invalid; the identity-mismatch wipe
 *     ('account_mismatch') is accepted by the reauth_reason CHECK, proven content-free, and fenced on the version;
 *   - rpa_retry_queue.provider_account_id: stored trimmed by rpa_retry_queue_accept, returned by the claim, shape
 *     CHECK enforced, exactly one accept overload, the 8-argument positional call still works (default NULL).
 * Every case runs inside a transaction that is rolled back. Throwaway loopback DB only (W6_DB_URL). Synthetic values.
 */
import { db, inRollback } from './setup';

const mockConfig = { ENCRYPTION_KEY: '7'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));
jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'rpae2e'));
jest.mock('../../db/writeOwner', () => ({
  __esModule: true,
  ownedDbTable: (table: string) => require('../../db/supabaseClient').supabase.from(table),
  ownedDbRpc: (fn: string, args: Record<string, unknown>) => require('../../db/supabaseClient').supabase.rpc(fn, args),
}));

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error('rpa_session_restore_end_to_end refuses a non-loopback W6_DB_URL');
}

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
const { rpaTenantSessionEligibility } = require('../../services/rpaWorker/tenantSessionEligibility');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG = '0eda0896-0000-4000-8000-0000000000f1';
const ORG_2 = '0eda0896-0000-4000-8000-0000000000f2';
const MEMBER = 'ACoAAArealschemaMem001';
const SECRET = 'SYNTHETIC-REALSCHEMA-COOKIE-VALUE';
const STATE = { cookies: [{ name: 'synthetic_sess', value: SECRET, domain: '.example.invalid', path: '/' }], origins: [] };
const K = (org = ORG) => ({ organizationId: org, platform: 'linkedin', providerAccountId: MEMBER });
/** C1: a server sign-in session is sealed for Sales Navigator reads (remoteLoginSession saves with this purpose). */
const KP = (org = ORG) => ({ ...K(org), purpose: 'salesnav_read' });
const ACTOR = { actorUserId: null, source: 'realschema_test' };
/** P0-5: the run user the eligibility read is asked for; the row's binder is set to it (bound_by_user_id has no FK). */
const RUN_USER = '0eda0896-0000-4000-8000-0000000000a1';
const bindTo = (user: string | null, org = ORG) => q(`UPDATE public.rpa_sessions SET bound_by_user_id = $1 WHERE organization_id = $2`, [user, org]);
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const rowOf = async (org = ORG) => (await q(
  `SELECT organization_id, platform, provider_account_id, session_state, encryption_key_id, reauth_reason, storage_state, storage_state::text AS raw, updated_at
     FROM public.rpa_sessions WHERE organization_id = $1 AND platform = 'linkedin' AND provider_account_id = $2`, [org, MEMBER])).rows[0];
const open = rpaTenantSessionEligibility({ rpaLoginDisabled: false });

async function attempt(sql: string, params: unknown[] = []): Promise<string | null> {
  await q('SAVEPOINT a');
  try { await q(sql, params); await q('RELEASE SAVEPOINT a'); return null; } catch (e) { await q('ROLLBACK TO SAVEPOINT a'); return (e as { code?: string }).code ?? 'error'; }
}
async function tenants() {
  await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'rpa e2e A'), ($2, 'rpa e2e B') ON CONFLICT (id) DO NOTHING`, [ORG, ORG_2]);
}
beforeEach(() => { mockConfig.ENCRYPTION_KEY = '7'.repeat(64); mockConfig.ENCRYPTION_KEY_PREVIOUS = undefined; jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

describe('encrypted at rest, restored exactly (real rpa_sessions)', () => {
  it('save writes ONLY the envelope (CHECK-accepted, key id recorded, no plaintext anywhere); restore returns the exact state', async () => {
    await inRollback(async () => {
      await tenants();
      const { keyId } = await store.saveRpaSession(K(), STATE, undefined, ACTOR);
      const row = await rowOf();
      expect(row).toMatchObject({ session_state: 'active', encryption_key_id: keyId, reauth_reason: null });
      expect(Object.keys(row.storage_state).sort()).toEqual(['account_tier_verified', 'alg', 'ciphertext', 'format']);
      expect(row.raw).not.toContain(SECRET);
      expect(row.raw).not.toContain('synthetic_sess');
      const r = await store.restoreRpaSession(K());
      expect(r).toMatchObject({ ok: true, state: STATE, keyId });
      expect(new Date(r.version.updatedAt).getTime()).toBe(new Date(row.updated_at).getTime());
      // audit: who/what, never the secret
      const audits = (await q(`SELECT action, metadata::text AS m FROM public.audit_events WHERE metadata->>'organization_id' = $1`, [ORG])).rows;
      expect(audits.map((a: { action: string }) => a.action)).toContain('rpa_session.saved');
      expect(audits.every((a: { m: string }) => !a.m.includes(SECRET))).toBe(true);
    });
  });

  it('a ciphertext copied onto ANOTHER tenant\'s row is refused (binding_mismatch); control: its own row restores', async () => {
    await inRollback(async () => {
      await tenants();
      await store.saveRpaSession(K(ORG), STATE, undefined, ACTOR);
      // the account binds to one organization (uq_rpa_sessions_bound_account): revoke A, then B logs in
      await store.revokeRpaSession(K(ORG), ACTOR);
      await store.saveRpaSession(K(ORG_2), { cookies: [], origins: [] }, undefined, ACTOR);
      const a = await q(`SELECT storage_state FROM public.rpa_sessions WHERE organization_id = $1`, [ORG_2]);
      expect(a.rows).toHaveLength(1);
      const sealedForA = store.sealRpaSession(K(ORG), STATE);
      await q(`UPDATE public.rpa_sessions SET storage_state = $1::jsonb, encryption_key_id = $2 WHERE organization_id = $3`, [JSON.stringify(sealedForA.envelope), sealedForA.keyId, ORG_2]);
      expect(await store.restoreRpaSession(K(ORG_2))).toEqual({ ok: false, reason: 'binding_mismatch' });
      const own = store.sealRpaSession(K(ORG_2), STATE);
      await q(`UPDATE public.rpa_sessions SET storage_state = $1::jsonb, encryption_key_id = $2 WHERE organization_id = $3`, [JSON.stringify(own.envelope), own.keyId, ORG_2]);
      expect(await store.restoreRpaSession(K(ORG_2))).toMatchObject({ ok: true, state: STATE });
    });
  });

  it('a ring that lacks the sealing key cannot restore (undecryptable); with it as the PREVIOUS key it restores (rotation)', async () => {
    await inRollback(async () => {
      await tenants();
      await store.saveRpaSession(K(), STATE, undefined, ACTOR);
      mockConfig.ENCRYPTION_KEY = '8'.repeat(64);
      expect(await store.restoreRpaSession(K())).toMatchObject({ ok: false });
      mockConfig.ENCRYPTION_KEY_PREVIOUS = '7'.repeat(64);
      expect(await store.restoreRpaSession(K())).toMatchObject({ ok: true, state: STATE });
    });
  });
});

describe('lifecycle on the real row: eligibility and the identity-mismatch wipe', () => {
  it('eligible -> expired -> session_invalid; an unscoped session is purpose_mismatch (C1, not wiped); the default instance reads (C11), the explicit block answers login_disabled', async () => {
    await inRollback(async () => {
      await tenants();
      // C1: saved exactly as the server sign-in saves it (purpose salesnav_read sealed in the envelope)
      await store.saveRpaSession(KP(), STATE, { expires_at: new Date(Date.now() + 3_600_000).toISOString() }, ACTOR);
      // P0-5: a row with no binder is nobody's session; bound to the run user it is eligible for that user only
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toEqual({ eligible: false, reason: 'no_session', detail: 'bound_by_other_user' });
      await bindTo(RUN_USER);
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${MEMBER}` });
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: '0eda0896-0000-4000-8000-0000000000a2' }))
        .toEqual({ eligible: false, reason: 'no_session', detail: 'bound_by_other_user' });
      expect(await open.forMember({ organizationId: ORG_2, memberId: MEMBER, userId: RUN_USER })).toMatchObject({ eligible: false, reason: 'no_session' });
      // C11: the DEFAULT instance no longer short-circuits (SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED = false): it reads the same answer
      expect(await rpaTenantSessionEligibility().forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER }))
        .toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${MEMBER}` });
      // CONTROL: the block, when set explicitly, still answers login_disabled before any read
      expect(await rpaTenantSessionEligibility({ rpaLoginDisabled: true }).forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER }))
        .toEqual({ eligible: false, reason: 'login_disabled', detail: 'rpa_login_disabled' });
      // C1: an UNSCOPED session (no purpose sealed - e.g. one saved before C1) is refused as purpose_mismatch and NOT wiped
      const unscoped = store.sealRpaSession(K(), STATE);
      await q(`UPDATE public.rpa_sessions SET storage_state = $1::jsonb, encryption_key_id = $2 WHERE organization_id = $3`, [JSON.stringify(unscoped.envelope), unscoped.keyId, ORG]);
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toEqual({ eligible: false, reason: 'session_invalid', detail: 'purpose_mismatch' });
      expect((await rowOf()).session_state).toBe('active');
      // control: the same row re-sealed for salesnav_read is eligible again
      const scoped = store.sealRpaSession(KP(), STATE);
      await q(`UPDATE public.rpa_sessions SET storage_state = $1::jsonb, encryption_key_id = $2 WHERE organization_id = $3`, [JSON.stringify(scoped.envelope), scoped.keyId, ORG]);
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${MEMBER}` });
      await q(`UPDATE public.rpa_sessions SET expires_at = now() - interval '1 minute' WHERE organization_id = $1`, [ORG]);
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toEqual({ eligible: false, reason: 'session_invalid', detail: 'expired' });
    });
  });

  it('account_mismatch wipe: CHECK-accepted reason, proven content-free, restore refused; a STALE version wipes nothing', async () => {
    await inRollback(async () => {
      await tenants();
      await store.saveRpaSession(K(), STATE, undefined, ACTOR);
      const seen = await store.restoreRpaSession(K());
      // stale: the row moved on (a fresh login) since the worker restored it
      await q(`UPDATE public.rpa_sessions SET updated_at = updated_at + interval '1 second' WHERE organization_id = $1`, [ORG]);
      expect(await store.markRpaSessionReauthRequired(K(), 'account_mismatch', { source: 'rpa_runner' }, seen.version))
        .toMatchObject({ credentials_deleted: false, credentials_reason: 'stale_observation' });
      expect((await rowOf()).session_state).toBe('active');
      // control: the current version is wiped
      const current = await store.restoreRpaSession(K());
      expect(await store.markRpaSessionReauthRequired(K(), 'account_mismatch', { source: 'rpa_runner' }, current.version))
        .toMatchObject({ credentials_deleted: true, session_state: 'reauth_required' });
      const row = await rowOf();
      expect(row).toMatchObject({ session_state: 'reauth_required', reauth_reason: 'account_mismatch', encryption_key_id: null });
      expect(row.raw).not.toContain(SECRET);
      expect(await store.restoreRpaSession(K())).toMatchObject({ ok: false });
      await bindTo(RUN_USER);
      expect(await open.forMember({ organizationId: ORG, memberId: MEMBER, userId: RUN_USER })).toMatchObject({ eligible: false, reason: 'session_invalid' });
    });
  });
});

describe('rpa_retry_queue.provider_account_id (20270314000001 as edited)', () => {
  const ACTION = '0eda0896-0000-4000-8000-00000000a001';
  it('accept stores the account trimmed; the claim returns it; an absent account is NULL; exactly one overload', async () => {
    await inRollback(async () => {
      const a = await q(`SELECT * FROM public.rpa_retry_queue_accept($1,$2,'twitter','like','u',NULL,NULL,NULL,$3)`, [ORG, ACTION, '  acct-e2e-1  ']);
      expect(a.rows[0].accepted).toBe(true);
      const c = await q(`SELECT id, provider_account_id FROM public.claim_rpa_retry_queue('wkr', 60, 10, $1)`, [ORG]);
      expect(c.rows).toEqual([{ id: a.rows[0].queue_id, provider_account_id: 'acct-e2e-1' }]);
      // the 8-argument positional call (pre-change callers) still resolves: default NULL
      const b = await q(`SELECT * FROM public.rpa_retry_queue_accept($1,gen_random_uuid(),'twitter','like','u',NULL,NULL,NULL)`, [ORG]);
      const stored = await q(`SELECT provider_account_id FROM public.rpa_retry_queue WHERE id = $1`, [b.rows[0].queue_id]);
      expect(stored.rows[0].provider_account_id).toBeNull();
      const n = await q(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'public' AND p.proname = 'rpa_retry_queue_accept'`);
      expect(n.rows[0].n).toBe(1);
    });
  });
  it('the shape CHECK refuses an untrimmed or over-long account written directly; control: a clean one is accepted', async () => {
    await inRollback(async () => {
      const ins = (v: string) => attempt(
        `INSERT INTO public.rpa_retry_queue (action_id, organization_id, platform, action_type, target_url, provider_account_id) VALUES (gen_random_uuid(), $1, 'twitter', 'like', 'u', $2)`, [ORG, v]);
      expect(await ins(' padded')).toBe('23514');
      expect(await ins('x'.repeat(257))).toBe('23514');
      expect(await ins('acct-clean')).toBeNull();
    });
  });
});
