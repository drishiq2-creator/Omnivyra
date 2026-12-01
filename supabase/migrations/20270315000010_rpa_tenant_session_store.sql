-- ============================================================================
-- rpa_sessions: encrypted tenant + provider-account session store (D2)
-- (version 20270315000010)
-- prepared 2026-11-28 (owner decision D2, Workstream 2) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY. rpa_sessions (20260527_phase7_rpa_operations) stores Playwright
-- storageState (session cookies) as PLAINTEXT jsonb, one row per
-- (organization_id, platform). Owner decision #17 closed the write path
-- (410 RPA_DISABLED) until encrypted storage ships. D2 approves that storage:
--   * keyed by (organization_id, platform, provider_account_id) - one tenant
--     may hold several provider accounts, and no account's session can stand
--     in for another's;
--   * nothing but an AES-256-GCM envelope (backend/auth/encryptionKeyRing via
--     backend/services/rpaWorker/rpaSessionStore.sealRpaSession) or a
--     content-free marker can be stored - enforced HERE by a CHECK, so a
--     writer that forgets to encrypt fails at the database;
--   * the key id that sealed the envelope is recorded (encryption_key_id) so a
--     key rotation can find what still needs re-sealing;
--   * an explicit lifecycle: active / reauth_required / revoked.
--
-- WHAT CHANGES (rpa_sessions is EXTENDED; no second session table)
--   1. Columns (ADD COLUMN IF NOT EXISTS): provider_account_id text,
--      encryption_key_id text, session_state text NOT NULL DEFAULT
--      'reauth_required', reauth_reason text, revoked_at timestamptz,
--      bound_by_user_id uuid (review2 S3-4: the user whose login bound the
--      account; another user may overwrite it only with the org admin role).
--      The fail-safe DEFAULT means every PRE-EXISTING row starts non-active.
--   2. At-rest scrub of every pre-existing row (carried forward from the held,
--      never-landed 20261231000010_rpa_legacy_session_invalidation, with the
--      k1-aware predicate of 49517f060): storage_state is overwritten IN PLACE
--      with the marker
--        { format: 'omnivyra.rpa_session.invalidated', reason, invalidated_at }
--      reason = 'legacy_plaintext' (anything that is not an envelope) or
--      'account_unbound' (a v1 envelope sealed before sessions were bound to
--      a provider account - it cannot be attributed to one, so it is not
--      trusted). account_tier is cleared, expires_at clamped to now().
--      Plaintext is NEVER decrypted, copied, re-encrypted or logged: the
--      organisation logs in again. No row is deleted (the row tells health /
--      callback "reauth_required" instead of "never connected").
--   3. One audit_events row per (organization_id, platform, reason) with a
--      COUNT only (action 'rpa_session.invalidated_at_rest'), never content.
--      company_id is set only when the organization is a companies row (FK).
--   4. CHECK constraints: session_state domain; reauth_reason shape; the
--      at-rest shape (active => bound, keyed envelope with ONLY the envelope
--      keys; non-active => a marker with ONLY marker keys, so no ciphertext or
--      cookie can sit on a revoked / reauth row).
--   5. Unique key (organization_id, platform, provider_account_id) replaces
--      uq_rpa_sessions_org_platform. Review2 S3-4: partial unique index
--      uq_rpa_sessions_bound_account (platform, provider_account_id) WHERE
--      the row is not revoked: one provider account is bound to at most ONE
--      organization at a time (the login routes still take the account id from
--      the client; server-side verification is an activation prerequisite).
--   6. REVOKE ALL on rpa_sessions FROM PUBLIC, anon, authenticated. The pre-image
--      in this tree is 20260527_phase7_rpa_operations (no explicit grants: client
--      roles hold the Supabase default privileges). A separate narrowing
--      (20270204000000) exists only on another, unmerged branch - not in this
--      tree; this REVOKE is idempotent if it is ever applied first.
--      service_role keeps its grants. No functions, triggers or schedules.
--   7. Postconditions (count-only messages).
--
-- Rollback: supabase/migrations/rollbacks/rpa_tenant_session_store_rollback.sql
-- (structure only; the scrub is irreversible by design).
-- Operator note: superseded plaintext tuples stay in the heap until VACUUM
-- (cannot run inside this transaction): VACUUM (VERBOSE OFF) public.rpa_sessions;
-- Plaintext in backups / PITR / WAL expires only with their retention.
-- ============================================================================

BEGIN;
-- K3 (Agent F, 2026-11-29): bound every lock wait and every statement, so an apply never queues behind live
-- traffic for long (ACCESS EXCLUSIVE waiters block every later reader). SET LOCAL ends with this transaction,
-- so re-running the file is unaffected (idempotence unchanged).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $pre$
BEGIN
  IF to_regclass('public.rpa_sessions') IS NULL THEN
    RAISE EXCEPTION 'rpa tenant session store: public.rpa_sessions is absent (apply 20260527_phase7_rpa_operations first)';
  END IF;
  IF to_regclass('public.audit_events') IS NULL THEN
    RAISE EXCEPTION 'rpa tenant session store: public.audit_events is absent';
  END IF;
END
$pre$;

-- ── 1. columns ──────────────────────────────────────────────────────────────
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS provider_account_id text;
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS encryption_key_id text;
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS session_state text NOT NULL DEFAULT 'reauth_required';
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS reauth_reason text;
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE public.rpa_sessions ADD COLUMN IF NOT EXISTS bound_by_user_id uuid;

-- ── 2 + 3. at-rest scrub of every row that is not an active, bound envelope ─
-- Candidate = not (active AND bound keyed envelope) AND not already a marker.
-- On first apply every row is non-active (step 1 default), so every non-marker
-- row is scrubbed; on a re-apply after new logins, active bound envelopes are
-- untouched and the loop matches nothing.
DO $scrub$
DECLARE
  v_batch      integer;
  v_iterations integer := 0;
BEGIN
  LOOP
    WITH candidates AS (
      SELECT s.id,
             CASE
               WHEN COALESCE(
                      jsonb_typeof(s.storage_state) = 'object'
                      AND s.storage_state->>'format' = 'omnivyra.rpa_session.v1'
                      AND s.storage_state->>'alg' = 'aes-256-gcm'
                      AND jsonb_typeof(s.storage_state->'ciphertext') = 'string'
                      AND (s.storage_state->>'ciphertext') ~ '^(k1:[0-9a-f]{8}:)?[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$',
                      false)
                 THEN 'account_unbound'
               ELSE 'legacy_plaintext'
             END AS reason
        FROM public.rpa_sessions s
       WHERE NOT COALESCE(
               s.session_state = 'active'
               AND s.provider_account_id IS NOT NULL
               AND s.encryption_key_id IS NOT NULL
               AND jsonb_typeof(s.storage_state) = 'object'
               AND s.storage_state->>'format' = 'omnivyra.rpa_session.v1',
               false)
         AND NOT COALESCE(
               jsonb_typeof(s.storage_state) = 'object'
               AND s.storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked')
               AND (s.storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb,
               false)
       ORDER BY s.id
       LIMIT 500
       FOR UPDATE
    ),
    scrubbed AS (
      UPDATE public.rpa_sessions s
         SET storage_state = jsonb_build_object(
               'format', 'omnivyra.rpa_session.invalidated',
               'reason', c.reason,
               'invalidated_at', now()),
             session_state     = 'reauth_required',
             reauth_reason     = c.reason,
             encryption_key_id = NULL,
             account_tier      = NULL,
             expires_at        = LEAST(COALESCE(s.expires_at, now()), now()),
             updated_at        = now()
        FROM candidates c
       WHERE s.id = c.id
      RETURNING s.organization_id, s.platform, c.reason
    ),
    audited AS (
      INSERT INTO public.audit_events
             (company_id, actor_type, action, resource_type, resource_id, severity, metadata)
      SELECT (SELECT co.id FROM public.companies co WHERE co.id = g.organization_id),
             'system', 'rpa_session.invalidated_at_rest', 'rpa_session', NULL, 'warning',
             jsonb_build_object(
               'organization_id', g.organization_id,
               'platform', g.platform,
               'reason', g.reason,
               'rows_invalidated', g.n,
               'migration_version', '20270315000010')
        FROM (SELECT organization_id, platform, reason, count(*)::integer AS n
                FROM scrubbed GROUP BY organization_id, platform, reason) g
      RETURNING (metadata->>'rows_invalidated')::integer AS n
    )
    SELECT COALESCE(sum(n), 0)::integer INTO v_batch FROM audited;

    EXIT WHEN v_batch = 0;

    v_iterations := v_iterations + 1;
    IF v_iterations > 10000 THEN
      RAISE EXCEPTION 'rpa tenant session store: scrub exceeded its iteration bound';
    END IF;
  END LOOP;
END
$scrub$;

-- Marker rows that predate session_state (e.g. written by an earlier scrub) must
-- not stay 'active' and carry their marker's reason. Content-free, so no audit row.
-- F-R5 (owner F-Q7, 2026-11-29): digits are allowed, so the 2026-11-10 Production containment marker keeps its true
-- reason 'containment_17a' instead of being normalised to 'invalidated' (the discriminator that proves which
-- operation wrote the marker).
UPDATE public.rpa_sessions
   SET session_state = CASE WHEN session_state = 'active' THEN 'reauth_required' ELSE session_state END,
       reauth_reason = COALESCE(reauth_reason,
                                CASE WHEN (storage_state->>'reason') ~ '^[a-z0-9_]{1,40}$'
                                     THEN storage_state->>'reason' ELSE 'invalidated' END),
       encryption_key_id = NULL
 WHERE (session_state = 'active' OR reauth_reason IS NULL)
   AND storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked');

-- ── 4. constraints ──────────────────────────────────────────────────────────
ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_session_state_chk;
ALTER TABLE public.rpa_sessions ADD CONSTRAINT rpa_sessions_session_state_chk
  CHECK (session_state IN ('active', 'reauth_required', 'revoked'));

ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_reauth_reason_chk;
ALTER TABLE public.rpa_sessions ADD CONSTRAINT rpa_sessions_reauth_reason_chk
  CHECK (reauth_reason IS NULL OR reauth_reason ~ '^[a-z0-9_]{1,40}$');

-- F-R1: a re-apply after the rollback replaces the rollback's interim no-plaintext guard with the at-rest CHECK
-- below, which is strictly stronger (same transaction: there is no moment without a guard).
ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_no_plaintext_chk;
ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_at_rest_chk;
ALTER TABLE public.rpa_sessions ADD CONSTRAINT rpa_sessions_at_rest_chk CHECK (
  COALESCE(
    (    session_state = 'active'
     AND provider_account_id IS NOT NULL
     AND length(provider_account_id) BETWEEN 1 AND 256
     AND provider_account_id = btrim(provider_account_id)
     AND encryption_key_id ~ '^[0-9a-f]{8}$'
     AND jsonb_typeof(storage_state) = 'object'
     AND storage_state->>'format' = 'omnivyra.rpa_session.v1'
     AND storage_state->>'alg' = 'aes-256-gcm'
     AND jsonb_typeof(storage_state->'ciphertext') = 'string'
     AND (storage_state->>'ciphertext') ~ '^(k1:[0-9a-f]{8}:)?[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
     AND COALESCE(jsonb_typeof(storage_state->'account_tier_verified'), 'boolean') = 'boolean'
     AND (storage_state - ARRAY['format', 'alg', 'ciphertext', 'account_tier_verified']) = '{}'::jsonb
     AND revoked_at IS NULL)
    OR
    (    session_state IN ('reauth_required', 'revoked')
     AND encryption_key_id IS NULL
     AND jsonb_typeof(storage_state) = 'object'
     AND storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked')
     AND (storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb),
    false)
);

-- ── 5. key ──────────────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_org_platform_account
  ON public.rpa_sessions (organization_id, platform, provider_account_id);
DROP INDEX IF EXISTS public.uq_rpa_sessions_org_platform;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_bound_account
  ON public.rpa_sessions (platform, provider_account_id)
  WHERE session_state <> 'revoked' AND provider_account_id IS NOT NULL;

-- ── 6. client privileges ────────────────────────────────────────────────────
REVOKE ALL ON TABLE public.rpa_sessions FROM PUBLIC, anon, authenticated;

COMMENT ON COLUMN public.rpa_sessions.provider_account_id IS
  'Provider account the session belongs to (e.g. LinkedIn member id). Part of the key; also sealed inside the ciphertext and checked on restore.';
COMMENT ON COLUMN public.rpa_sessions.encryption_key_id IS
  'encryptionKeyRing key id (8 hex) that sealed storage_state; null for markers. Used to find rows to re-seal after a key rotation.';
COMMENT ON COLUMN public.rpa_sessions.bound_by_user_id IS
  'User whose login bound this provider account (rpaSessionStore.saveRpaSession). Another user may overwrite the binding only with the org admin role (rpaSessionBinding).';
COMMENT ON COLUMN public.rpa_sessions.session_state IS
  'active (usable encrypted envelope) | reauth_required (marker; new login needed) | revoked (marker; disconnected). Non-active rows hold no session material (rpa_sessions_at_rest_chk).';
COMMENT ON TABLE public.rpa_sessions IS
  'Encrypted Playwright storageState per (organization_id, platform, provider_account_id). Only rpaSessionStore writes it; service role only. Migration 20270315000010.';

-- ── 7. postconditions ───────────────────────────────────────────────────────
DO $post$
DECLARE
  v_left bigint;
  v_held text[] := ARRAY[]::text[];
  r text;
  p text;
  privs text[] := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
BEGIN
  SELECT count(*) INTO v_left
    FROM public.rpa_sessions s
   WHERE s.session_state <> 'active'
     AND s.storage_state ? 'ciphertext';
  IF v_left <> 0 THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: % non-active row(s) still hold a ciphertext', v_left;
  END IF;

  SELECT count(*) INTO v_left
    FROM public.rpa_sessions s
   WHERE s.storage_state ? 'cookies' OR s.storage_state ? 'origins';
  IF v_left <> 0 THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: % row(s) still hold plaintext storageState keys', v_left;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.rpa_sessions'::regclass
                    AND conname = 'rpa_sessions_at_rest_chk' AND convalidated) THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: rpa_sessions_at_rest_chk missing or not validated';
  END IF;
  IF to_regclass('public.uq_rpa_sessions_org_platform_account') IS NULL THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: uq_rpa_sessions_org_platform_account missing';
  END IF;
  IF to_regclass('public.uq_rpa_sessions_bound_account') IS NULL THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: uq_rpa_sessions_bound_account missing';
  END IF;
  IF to_regclass('public.uq_rpa_sessions_org_platform') IS NOT NULL THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: uq_rpa_sessions_org_platform still present';
  END IF;

  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN CONTINUE; END IF;
    FOREACH p IN ARRAY privs LOOP
      IF has_table_privilege(r, 'public.rpa_sessions', p) THEN
        v_held := v_held || format('%s %s', r, p);
      END IF;
    END LOOP;
  END LOOP;
  -- PUBLIC from the ACL itself (grantee oid 0). information_schema.role_table_grants
  -- shows only grants the CURRENT role can see (its own / its roles'), so it is not a
  -- proof that PUBLIC holds nothing (review2 S3-8).
  IF EXISTS (SELECT 1
               FROM pg_class c
               CROSS JOIN LATERAL aclexplode(c.relacl) a
              WHERE c.oid = 'public.rpa_sessions'::regclass
                AND a.grantee = 0) THEN
    v_held := array_append(v_held, 'PUBLIC'::text);
  END IF;
  IF array_length(v_held, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'rpa tenant session store postcondition: client privileges still held: %', array_to_string(v_held, '; ');
  END IF;
END
$post$;

COMMIT;
