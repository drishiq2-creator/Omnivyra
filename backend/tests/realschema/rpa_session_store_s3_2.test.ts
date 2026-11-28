/**
 * Review2 S3-2 (+ S3-1, S3-4, S3-8): migration 20270315000010_rpa_tenant_session_store
 * and its rollback on REAL PostgreSQL.
 *
 *   - scrub: every pre-existing row (plaintext storageState; a v1 envelope sealed
 *     before account binding) becomes a content-free marker, with count-only audit
 *     rows whose company_id is set only for a companies row;
 *   - the encrypted-only CHECK (rpa_sessions_at_rest_chk) refuses plaintext, an
 *     unbound / keyless envelope, extra keys, and ciphertext on a non-active row;
 *   - S3-4: one provider account is bound to at most one organization;
 *   - S3-8: the PUBLIC postcondition catches a GRANT ... TO PUBLIC;
 *   - S3-1: the rollback runs after a re-login (deletes provably content-free
 *     markers only) and still refuses several envelopes per (org, platform).
 * Each case runs the ROLLBACK (to the pre-image) and the MIGRATION bodies inside
 * one transaction that is rolled back. Throwaway loopback DB only (W6_DB_URL).
 */
import fs from 'fs';
import path from 'path';
import { db, inRollback } from './setup';

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error('rpa_session_store_s3_2 refuses a non-loopback W6_DB_URL');
}

const ROOT = path.join(__dirname, '..', '..', '..');
/** The file without its own BEGIN; / COMMIT; (the test's transaction wraps it). */
const body = (rel: string) =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
const MIGRATION = body('supabase/migrations/20270315000010_rpa_tenant_session_store.sql');
const ROLLBACK = body('supabase/migrations/rollbacks/rpa_tenant_session_store_rollback.sql');
const POSTCONDITION = MIGRATION.slice(MIGRATION.indexOf('DO $post$'), MIGRATION.lastIndexOf('$post$') + '$post$;'.length);

/** Synthetic tenants for a disposable DB. Never production identifiers. */
const ORG = '0eda0896-0000-4000-8000-0000000000e1';
const ORG_NOT_COMPANY = '0eda0896-0000-4000-8000-0000000000e2';
const ORG_2 = '0eda0896-0000-4000-8000-0000000000e3';
const CT = `${'0'.repeat(24)}:${'0'.repeat(32)}:ab`;
const ENVELOPE = { format: 'omnivyra.rpa_session.v1', alg: 'aes-256-gcm', ciphertext: CT, account_tier_verified: false };
const MARKER = { format: 'omnivyra.rpa_session.invalidated', reason: 'expired', invalidated_at: '2026-11-28T00:00:00Z' };
const PLAINTEXT = { cookies: [{ name: 'fake_sess', value: 'FAKE-REALSCHEMA-COOKIE', domain: '.example.invalid' }], origins: [] };

const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

/** Run `sql` in a savepoint; return the error code (or null), leaving the outer transaction usable. */
async function attempt(sql: string, params: unknown[] = []): Promise<string | null> {
  await q('SAVEPOINT s');
  try {
    await q(sql, params);
    await q('RELEASE SAVEPOINT s');
    return null;
  } catch (e) {
    await q('ROLLBACK TO SAVEPOINT s');
    return (e as { code?: string; message?: string }).code ?? (e as Error).message;
  }
}
async function attemptMessage(sql: string): Promise<string | null> {
  await q('SAVEPOINT s');
  try {
    await q(sql);
    await q('RELEASE SAVEPOINT s');
    return null;
  } catch (e) {
    await q('ROLLBACK TO SAVEPOINT s');
    return (e as Error).message;
  }
}

/** Insert one row; returns the error code (null = accepted). `extra.platform` defaults to linkedin. */
const ins = async (org: string, state: unknown, extra: Record<string, unknown> = {}) => {
  const { platform = 'linkedin', ...rest } = extra;
  const cols = ['organization_id', 'platform', 'storage_state', ...Object.keys(rest)];
  const vals = [org, platform, JSON.stringify(state), ...Object.values(rest)];
  const ph = cols.map((c, i) => (c === 'storage_state' ? `$${i + 1}::jsonb` : `$${i + 1}`));
  return attempt(`INSERT INTO public.rpa_sessions (${cols.join(', ')}) VALUES (${ph.join(', ')})`, vals);
};
const activeEnvelope = (account: string, keyId = '0123abcd') => ({ session_state: 'active', provider_account_id: account, encryption_key_id: keyId });

async function preImageWithLegacyRows() {
  await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'S3-2 tenant') ON CONFLICT (id) DO NOTHING`, [ORG]);
  await q(ROLLBACK);
  // The scenario exists: the pre-image has no session_state column and accepts plaintext.
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='rpa_sessions'`)).rows.map((r) => r.column_name);
  expect(cols).not.toContain('session_state');
  // F-R1 (Agent F, 2026-11-29): the rollback never re-enables plaintext storage - it leaves the validated
  // rpa_sessions_no_plaintext_chk. PRODUCTION's pre-image (20260527) has no such guard, and that is the state the
  // forward migration must scrub, so the guard is removed here to rebuild the real pre-image. Behaviour of the guard
  // itself (plaintext refused after the rollback, a marker admitted) is proven by
  // C:/omnivyra-archive/tools/agentF/f-migration-data-proof.sql and pinned in rpaTenantSessionMigration.test.ts.
  expect((await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.rpa_sessions'::regclass
                     AND conname = 'rpa_sessions_no_plaintext_chk' AND convalidated`)).rows[0].n).toBe(1);
  await q(`ALTER TABLE public.rpa_sessions DROP CONSTRAINT rpa_sessions_no_plaintext_chk`);
  await q(`INSERT INTO public.rpa_sessions (organization_id, platform, storage_state, account_tier, expires_at)
           VALUES ($1, 'linkedin', $2::jsonb, 'business', now() + interval '7 days'),
                  ($1, 'twitter',  $3::jsonb, NULL, NULL),
                  ($4, 'linkedin', $2::jsonb, NULL, NULL)`,
    [ORG, JSON.stringify(PLAINTEXT), JSON.stringify(ENVELOPE), ORG_NOT_COMPANY]);
}

describe('20270315000010 on real PostgreSQL (review2 S3-2)', () => {
  it('scrub: plaintext and unbound envelopes become content-free markers; count-only audit, company_id only for a companies row', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      const rows = (await q(`SELECT organization_id, platform, storage_state, session_state, reauth_reason, encryption_key_id, account_tier,
                                    expires_at <= now() AS clamped
                               FROM public.rpa_sessions WHERE organization_id IN ($1, $2) ORDER BY organization_id, platform`, [ORG, ORG_NOT_COMPANY])).rows;
      expect(rows.map((r) => [r.platform, r.reauth_reason])).toEqual([['linkedin', 'legacy_plaintext'], ['twitter', 'account_unbound'], ['linkedin', 'legacy_plaintext']]);
      for (const r of rows) {
        expect(Object.keys(r.storage_state).sort()).toEqual(['format', 'invalidated_at', 'reason']);
        expect(r.storage_state.format).toBe('omnivyra.rpa_session.invalidated');
        expect(r).toMatchObject({ session_state: 'reauth_required', encryption_key_id: null, account_tier: null, clamped: true });
      }
      expect(JSON.stringify(rows)).not.toContain('FAKE-REALSCHEMA-COOKIE');
      expect(JSON.stringify(rows)).not.toContain(CT);
      const audits = (await q(`SELECT company_id, metadata FROM public.audit_events
                                WHERE action = 'rpa_session.invalidated_at_rest' AND metadata->>'organization_id' IN ($1, $2)
                                ORDER BY metadata->>'organization_id', metadata->>'platform'`, [ORG, ORG_NOT_COMPANY])).rows;
      expect(audits.map((a) => [a.company_id, a.metadata.platform, a.metadata.reason, a.metadata.rows_invalidated]))
        .toEqual([[ORG, 'linkedin', 'legacy_plaintext', 1], [ORG, 'twitter', 'account_unbound', 1], [null, 'linkedin', 'legacy_plaintext', 1]]);
      expect(JSON.stringify(audits)).not.toMatch(/FAKE-REALSCHEMA-COOKIE|ciphertext/);
      // Re-apply is idempotent (the scrub matches nothing more).
      await q(MIGRATION);
      expect(Number((await q(`SELECT count(*) AS n FROM public.audit_events WHERE action = 'rpa_session.invalidated_at_rest' AND metadata->>'organization_id' IN ($1, $2)`, [ORG, ORG_NOT_COMPANY])).rows[0].n)).toBe(3);
    });
  });

  it('the encrypted-only CHECK: only a bound keyed envelope (active) or a content-free marker is storable', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      // CONTROL: the two admitted shapes.
      expect(await ins(ORG, ENVELOPE, { ...activeEnvelope('acct-ok'), platform: 'reddit' })).toBeNull();
      expect(await ins(ORG, MARKER, { session_state: 'reauth_required', provider_account_id: 'acct-m', platform: 'reddit' })).toBeNull();
      // Refused (23514 check_violation).
      const refused: Array<[string, unknown, Record<string, unknown>]> = [
        ['plaintext storageState, active', PLAINTEXT, activeEnvelope('a1')],
        ['envelope without a provider account', ENVELOPE, { session_state: 'active', encryption_key_id: '0123abcd' }],
        ['envelope without a key id', ENVELOPE, { session_state: 'active', provider_account_id: 'a2' }],
        ['envelope with an extra key', { ...ENVELOPE, cookies: [] }, activeEnvelope('a3')],
        ['ciphertext on a reauth_required row', { ...MARKER, ciphertext: CT }, { session_state: 'reauth_required', provider_account_id: 'a4' }],
        ['envelope on a revoked row', ENVELOPE, { session_state: 'revoked', provider_account_id: 'a5' }],
        ['bad ciphertext shape', { ...ENVELOPE, ciphertext: 'not-hex' }, activeEnvelope('a6')],
      ];
      for (const [name, state, extra] of refused) {
        expect([name, await ins(ORG, state, { ...extra, platform: 'facebook' })]).toEqual([name, '23514']);
      }
    });
  });

  it('S3-4: a provider account is bound to at most one organization (a revoked binding frees it)', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      expect(await ins(ORG, ENVELOPE, { ...activeEnvelope('acct-shared'), platform: 'reddit' })).toBeNull();
      expect(await ins(ORG_2, ENVELOPE, { ...activeEnvelope('acct-shared'), platform: 'reddit' })).toBe('23505');
      await q(`UPDATE public.rpa_sessions SET session_state = 'revoked', encryption_key_id = NULL, revoked_at = now(),
                      storage_state = '{"format":"omnivyra.rpa_session.revoked","reason":"revoked","revoked_at":"2026-11-28T00:00:00Z"}'::jsonb
                WHERE organization_id = $1 AND provider_account_id = 'acct-shared'`, [ORG]);
      expect(await ins(ORG_2, ENVELOPE, { ...activeEnvelope('acct-shared'), platform: 'reddit' })).toBeNull();
    });
  });

  it('S3-8: the PUBLIC postcondition reads the ACL - a GRANT TO PUBLIC makes it raise; CONTROL: passes without it', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      expect(await attemptMessage(POSTCONDITION)).toBeNull();
      await q('GRANT SELECT ON public.rpa_sessions TO PUBLIC');
      expect(await attemptMessage(POSTCONDITION)).toMatch(/client privileges still held: .*PUBLIC/);
    });
  });

  it('S3-1: the rollback runs after a re-login (deletes only content-free markers sharing a pair)', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      // Re-login of (ORG, linkedin): the scrubbed NULL-account marker + the new account row.
      expect(await ins(ORG, ENVELOPE, activeEnvelope('acct-relogin'))).toBeNull();
      const pair = async () => (await q(`SELECT provider_account_id FROM public.rpa_sessions WHERE organization_id = $1 AND platform = 'linkedin'`, [ORG])).rows;
      expect((await pair()).length).toBe(2);
      expect(await attemptMessage(ROLLBACK)).toBeNull();
      // The envelope row is kept; the marker is gone; the lone markers of other pairs are kept.
      const after = (await q(`SELECT organization_id, platform, storage_state->>'format' AS f FROM public.rpa_sessions
                               WHERE organization_id IN ($1, $2) ORDER BY organization_id, platform`, [ORG, ORG_NOT_COMPANY])).rows;
      expect(after.map((r) => [r.platform, r.f])).toEqual([
        ['linkedin', 'omnivyra.rpa_session.v1'], ['twitter', 'omnivyra.rpa_session.invalidated'], ['linkedin', 'omnivyra.rpa_session.invalidated'],
      ]);
    });
  });

  it('S3-1 CONTROL: the rollback still refuses two ENVELOPE rows for one (org, platform), and deletes nothing then', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows();
      await q(MIGRATION);
      expect(await ins(ORG, ENVELOPE, activeEnvelope('acct-1'))).toBeNull();
      expect(await ins(ORG, ENVELOPE, activeEnvelope('acct-2'))).toBeNull();
      const before = Number((await q(`SELECT count(*) AS n FROM public.rpa_sessions WHERE organization_id = $1`, [ORG])).rows[0].n);
      expect(await attemptMessage(ROLLBACK)).toMatch(/rollback of 20270315000010 refused/);
      expect(Number((await q(`SELECT count(*) AS n FROM public.rpa_sessions WHERE organization_id = $1`, [ORG])).rows[0].n)).toBe(before);
    });
  });

  it('F-R1: after the rollback a plaintext storageState is REFUSED (23514) and a marker is admitted; CONTROL: the rebuilt pre-image admits plaintext', async () => {
    await inRollback(async () => {
      await preImageWithLegacyRows(); // the Production pre-image: plaintext rows were insertable (the control)
      await q(MIGRATION);
      expect(await attemptMessage(ROLLBACK)).toBeNull();
      expect(await ins(ORG_2, PLAINTEXT, { platform: 'reddit' })).toBe('23514');
      expect(await ins(ORG_2, { anything: 1 }, { platform: 'reddit' })).toBe('23514');
      expect(await ins(ORG_2, MARKER, { platform: 'reddit' })).toBeNull();
      // a re-apply replaces the interim guard with the stronger at-rest CHECK
      await q(MIGRATION);
      const names = (await q(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.rpa_sessions'::regclass
                                 AND conname IN ('rpa_sessions_no_plaintext_chk', 'rpa_sessions_at_rest_chk') ORDER BY 1`)).rows.map((r) => r.conname);
      expect(names).toEqual(['rpa_sessions_at_rest_chk']);
    });
  });
});
