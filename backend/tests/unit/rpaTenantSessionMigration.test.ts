/**
 * Static contract of migration 20270315000010_rpa_tenant_session_store and its rollback.
 * (Behaviour is proven by the local PG17 replay; this pins the text so a later edit that
 * weakens it turns a test red.) Also pins that the application's envelope / marker
 * formats and ciphertext shape are the ones the database enforces.
 */
import fs from 'fs';
import path from 'path';

const mockConfig = { ENCRYPTION_KEY: 'a'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: () => ({}) }));

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
/* eslint-enable @typescript-eslint/no-var-requires */

const root = path.join(__dirname, '..', '..', '..');
const MIG = path.join(root, 'supabase', 'migrations', '20270315000010_rpa_tenant_session_store.sql');
const RB = path.join(root, 'supabase', 'migrations', 'rollbacks', 'rpa_tenant_session_store_rollback.sql');
const code = (sql: string) => sql.replace(/--[^\n]*/g, '');
const mig = code(fs.readFileSync(MIG, 'utf8'));
const rb = code(fs.readFileSync(RB, 'utf8'));
const K1_SHAPE = "'^(k1:[0-9a-f]{8}:)?[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'";

describe('20270315000010 static contract', () => {
  it('is the only migration with this version', () => {
    const dir = path.join(root, 'supabase', 'migrations');
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('20270315000010'))).toEqual(['20270315000010_rpa_tenant_session_store.sql']);
  });

  it('extends rpa_sessions (no second session table) with guarded columns and a fail-safe default', () => {
    expect(mig).not.toMatch(/CREATE TABLE/i);
    for (const c of ['provider_account_id text', 'encryption_key_id text', "session_state text NOT NULL DEFAULT 'reauth_required'", 'reauth_reason text', 'revoked_at timestamptz', 'bound_by_user_id uuid']) {
      expect(mig).toContain(`ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS ${c};`);
    }
  });

  it('the at-rest CHECK admits only a bound keyed envelope (active) or a content-free marker', () => {
    const chk = mig.slice(mig.indexOf('ADD CONSTRAINT rpa_sessions_at_rest_chk'), mig.indexOf('CREATE UNIQUE INDEX'));
    expect(chk).toContain(K1_SHAPE);
    expect(chk).toContain("storage_state->>'format' = 'omnivyra.rpa_session.v1'");
    expect(chk).toContain("(storage_state - ARRAY['format', 'alg', 'ciphertext', 'account_tier_verified']) = '{}'::jsonb");
    expect(chk).toContain("(storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb");
    expect(chk).toContain("encryption_key_id ~ '^[0-9a-f]{8}$'");
    expect(chk).toContain('provider_account_id IS NOT NULL');
    expect(chk).toMatch(/session_state IN \('reauth_required', 'revoked'\)\s+AND encryption_key_id IS NULL/);
    // Same formats as the application.
    expect(chk).toContain(store.RPA_SESSION_ENVELOPE_FORMAT);
    expect(chk).toContain(store.RPA_SESSION_INVALIDATED_FORMAT);
    expect(chk).toContain(store.RPA_SESSION_REVOKED_FORMAT);
  });

  it('the application ciphertext shape is the one the CHECK enforces (legacy and k1)', () => {
    const re = new RegExp(K1_SHAPE.slice(1, -1));
    const sealed = store.sealRpaSession({ organizationId: 'o', platform: 'linkedin', providerAccountId: 'a' }, { cookies: [] });
    expect(re.test(sealed.envelope.ciphertext)).toBe(true);
    expect(re.test(`k1:0123abcd:${'0'.repeat(24)}:${'0'.repeat(32)}:ab`)).toBe(true);
    expect(re.test(`k2:0123abcd:${'0'.repeat(24)}:${'0'.repeat(32)}:ab`)).toBe(false);
  });

  it('scrub: markers are content-free, never derived from the old blob; counts-only audit; bounded', () => {
    const scrub = mig.slice(mig.indexOf('DO $scrub$'), mig.lastIndexOf('$scrub$'));
    const set = scrub.slice(scrub.indexOf('SET storage_state'), scrub.indexOf('FROM candidates c'));
    expect(set).toMatch(/jsonb_build_object\(\s*'format', 'omnivyra\.rpa_session\.invalidated',\s*'reason', c\.reason,\s*'invalidated_at', now\(\)\)/);
    expect(set).not.toMatch(/storage_state\s*(->|\|\||#>)/);
    expect(set).toContain('account_tier      = NULL');
    expect(set).toContain('encryption_key_id = NULL');
    expect(scrub).toContain(K1_SHAPE);
    expect(scrub).toMatch(/LIMIT 500\s+FOR UPDATE/);
    expect(scrub).toContain('IF v_iterations > 10000 THEN');
    const ins = scrub.slice(scrub.indexOf('INSERT INTO public.audit_events'), scrub.indexOf('RETURNING (metadata'));
    expect(ins).not.toMatch(/storage_state|ciphertext|cookie/i);
    expect(ins).toContain("'rows_invalidated', g.n");
  });

  it('key is (organization_id, platform, provider_account_id); old (org, platform) key dropped', () => {
    expect(mig).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_org_platform_account\n  ON public.rpa_sessions (organization_id, platform, provider_account_id);');
    expect(mig).toContain('DROP INDEX IF EXISTS public.uq_rpa_sessions_org_platform;');
  });

  it('revokes client roles; no functions, triggers, schedules, deletes or NOTICE output', () => {
    expect(mig).toContain('REVOKE ALL ON TABLE public.rpa_sessions FROM PUBLIC, anon, authenticated;');
    expect(mig).not.toMatch(/\bGRANT\b/);
    expect(mig).not.toMatch(/CREATE (OR REPLACE )?FUNCTION|SECURITY DEFINER|CREATE TRIGGER|cron\.schedule/i);
    expect(mig).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\s+(TABLE\s+)?public\./i);
    expect(mig).not.toMatch(/RAISE\s+(NOTICE|LOG|WARNING|INFO|DEBUG)/i);
    for (const e of mig.match(/RAISE EXCEPTION[^;]*;/g) ?? []) expect(e).not.toMatch(/storage_state->|cookie value/i);
    expect(mig).toContain('$post$');
  });

  it('review2 S3-4: one provider account is bound to at most one organization (partial unique index, postcondition, rollback)', () => {
    expect(mig).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_bound_account\s+ON public\.rpa_sessions \(platform, provider_account_id\)\s+WHERE session_state <> 'revoked' AND provider_account_id IS NOT NULL;/);
    expect(mig).toContain("to_regclass('public.uq_rpa_sessions_bound_account') IS NULL");
    expect(rb).toContain('DROP INDEX IF EXISTS public.uq_rpa_sessions_bound_account;');
    expect(rb).toContain('DROP COLUMN IF EXISTS bound_by_user_id;');
  });

  it('review2 S3-8: the PUBLIC postcondition reads the ACL (aclexplode, grantee 0), not information_schema', () => {
    const post = mig.slice(mig.indexOf('DO $post$'), mig.lastIndexOf('$post$'));
    expect(post).toMatch(/aclexplode\(c\.relacl\)/);
    expect(post).toMatch(/c\.oid = 'public\.rpa_sessions'::regclass\s+AND a\.grantee = 0/);
    expect(post).not.toMatch(/information_schema\.role_table_grants/);
    // text[] || 'PUBLIC' parses 'PUBLIC' as an ARRAY literal ("malformed array literal") on PG17.
    expect(post).toContain("v_held := array_append(v_held, 'PUBLIC'::text);");
  });

  it('review2 S3-1: the rollback deletes ONLY provably content-free markers that share a pair, before its guard', () => {
    const del = rb.slice(rb.indexOf('DELETE FROM public.rpa_sessions s'), rb.indexOf('DO $guard$'));
    expect(rb.indexOf('DELETE FROM public.rpa_sessions s')).toBeGreaterThan(-1);
    expect(rb.indexOf('DELETE FROM public.rpa_sessions s')).toBeLessThan(rb.indexOf('DO $guard$'));
    expect((rb.match(/\bDELETE\b/g) ?? []).length).toBe(1);
    // The deleted row must be a marker with ONLY the marker keys (the at-rest CHECK's test) ...
    expect(del).toMatch(/s\.session_state IN \('reauth_required', 'revoked'\)\s+AND s\.encryption_key_id IS NULL/);
    expect(del).toContain("(s.storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb");
    // ... and must share its (organization_id, platform) with a non-marker or a newer marker.
    expect(del).toMatch(/o\.organization_id = s\.organization_id\s+AND o\.platform = s\.platform\s+AND o\.id <> s\.id/);
    expect(del).toMatch(/NOT COALESCE\(\s+o\.session_state IN/);
    expect(del).toContain('(o.updated_at, o.id) > (s.updated_at, s.id)');
  });

  it('rollback: structure only, refuses when the old key cannot hold the rows, never re-grants', () => {
    expect(rb).toMatch(/HAVING count\(\*\) > 1/);
    expect(rb).toContain("RAISE EXCEPTION 'rollback of 20270315000010 refused");
    expect(rb).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_org_platform');
    expect(rb).not.toMatch(/\bGRANT\b/);
    expect(rb).not.toMatch(/\bUPDATE\b|\bINSERT\b/);
  });
});

describe('20270315000010 Agent F phase 3 (2026-11-29): F-R1, F-R5, K3', () => {
  const noPlain = /ADD CONSTRAINT rpa_sessions_no_plaintext_chk CHECK \(\s*COALESCE\(\s*jsonb_typeof\(storage_state\) = 'object'\s+AND storage_state->>'format' IN \('omnivyra\.rpa_session\.v1', 'omnivyra\.rpa_session\.invalidated',\s+'omnivyra\.rpa_session\.revoked'\)\s+AND NOT \(storage_state \? 'cookies'\)\s+AND NOT \(storage_state \? 'origins'\),\s+false\)\s*\);/;

  it('F-R1: the rollback installs the no-plaintext guard BEFORE it drops the at-rest CHECK (no window)', () => {
    expect(rb).toMatch(noPlain);
    expect(rb.indexOf('ADD CONSTRAINT rpa_sessions_no_plaintext_chk')).toBeLessThan(rb.indexOf('DROP CONSTRAINT IF EXISTS rpa_sessions_at_rest_chk'));
    expect(rb).toMatch(/conname = 'rpa_sessions_no_plaintext_chk' AND contype = 'c' AND convalidated/);
    expect(rb).toMatch(/storage_state \? 'cookies' OR storage_state \? 'origins'/);
  });

  it('F-R1 CONTROL: the guard pattern rejects a copy that drops the cookies clause', () => {
    expect(rb.replace("AND NOT (storage_state ? 'cookies')", '')).not.toMatch(noPlain);
  });

  it('F-R1: a re-apply of the forward file removes the interim guard (its at-rest CHECK is stronger)', () => {
    expect(mig).toMatch(/DROP CONSTRAINT IF EXISTS rpa_sessions_no_plaintext_chk;\s+ALTER TABLE public\.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_at_rest_chk;/);
  });

  it('F-R5: reauth_reason admits digits (containment_17a keeps its name) in BOTH the backfill and the CHECK', () => {
    expect(mig).toMatch(/\(storage_state->>'reason'\) ~ '\^\[a-z0-9_\]\{1,40\}\$'/);
    expect(mig).toMatch(/CHECK \(reauth_reason IS NULL OR reauth_reason ~ '\^\[a-z0-9_\]\{1,40\}\$'\)/);
    expect(/^[a-z0-9_]{1,40}$/.test('containment_17a')).toBe(true);
    expect(/^[a-z_]{1,40}$/.test('containment_17a')).toBe(false); // CONTROL: the old pattern dropped it
  });

  it('K3: the forward file bounds its locks and statements', () => {
    expect(mig).toMatch(/BEGIN;\s+SET LOCAL lock_timeout = '5s';\s+SET LOCAL statement_timeout = '120s';/);
  });
});
