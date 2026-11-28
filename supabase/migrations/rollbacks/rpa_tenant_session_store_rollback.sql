-- ROLLBACK for 20270315000010_rpa_tenant_session_store.sql — STRUCTURE ONLY.
--
-- Restores the pre-image of rpa_sessions' structure. The pre-image IN THIS TREE is
-- 20260527_phase7_rpa_operations.sql (CREATE TABLE rpa_sessions, unique
-- uq_rpa_sessions_org_platform, RLS + policy service_role_all, the table comment
-- restored below) - the same shape supabase/_schema/baseline.sql records:
--   * drops rpa_sessions_at_rest_chk, rpa_sessions_session_state_chk,
--     rpa_sessions_reauth_reason_chk;
--   * recreates uq_rpa_sessions_org_platform (organization_id, platform) and drops
--     uq_rpa_sessions_org_platform_account;
--   * drops uq_rpa_sessions_bound_account (review2 S3-4);
--   * drops provider_account_id, encryption_key_id, session_state, reauth_reason,
--     revoked_at, bound_by_user_id.
--
-- NOT restored (by design):
--   * the at-rest scrub. Plaintext was never copied anywhere and must not come back;
--     invalidated rows stay markers and their organisations log in again.
--   * client privileges. The REVOKE from PUBLIC/anon/authenticated is kept: re-granting
--     a credential table to client roles is never a rollback step. (The privilege
--     pre-image in this tree is 20260527_phase7_rpa_operations, which grants nothing
--     explicitly: client roles held whatever the Supabase default privileges gave -
--     D1 2026-11-10 found anon holding every table privilege. A separate narrowing,
--     version 20270204000000, exists only on another, unmerged branch - it is NOT in
--     this tree and is not a pre-image of anything here.)
--   * audit_events rows written by the scrub (the record of what was invalidated).
--
-- CONTENT-FREE MARKER ROWS ARE DELETED FIRST (review2 S3-1). After the forward
-- migration, the first re-login of an (organization, platform) leaves TWO rows: the
-- scrubbed legacy row (provider_account_id NULL, an invalidated marker) and the new
-- account row - which the old (organization_id, platform) key cannot hold. A row is
-- deleted only when it is PROVABLY content-free (non-active, no key id, storage_state
-- a marker with ONLY the marker keys - the same test as rpa_sessions_at_rest_chk) AND
-- its (organization_id, platform) has another row that is either not a marker or a
-- newer marker. So every row holding an envelope is kept, and a pair holding only
-- markers keeps its newest one ("reauth_required" stays visible). Nothing that could
-- hold session material is ever deleted.
--
-- REFUSES when the old key still cannot hold the data: more than one ENVELOPE row
-- per (organization_id, platform) - a tenant connected several provider accounts.
-- Resolve by revoking the extra accounts through rpaSessionStore.revokeRpaSession
-- first (an operator decision: revoke turns the row into a content-free 'revoked'
-- marker, which this rollback then deletes), then re-run.
--
-- After rollback, code older than this branch reads active envelopes as opaque jsonb;
-- that code must not be redeployed while RPA login is enabled (owner #17 keeps it off).

BEGIN;

DELETE FROM public.rpa_sessions s
 WHERE COALESCE(
         s.session_state IN ('reauth_required', 'revoked')
         AND s.encryption_key_id IS NULL
         AND jsonb_typeof(s.storage_state) = 'object'
         AND s.storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked')
         AND (s.storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb,
         false)
   AND EXISTS (
         SELECT 1
           FROM public.rpa_sessions o
          WHERE o.organization_id = s.organization_id
            AND o.platform = s.platform
            AND o.id <> s.id
            AND (NOT COALESCE(
         o.session_state IN ('reauth_required', 'revoked')
         AND o.encryption_key_id IS NULL
         AND jsonb_typeof(o.storage_state) = 'object'
         AND o.storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked')
         AND (o.storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb,
         false)
                 OR (o.updated_at, o.id) > (s.updated_at, s.id)));

DO $guard$
DECLARE
  v_dupes bigint;
BEGIN
  SELECT count(*) INTO v_dupes FROM (
    SELECT 1 FROM public.rpa_sessions GROUP BY organization_id, platform HAVING count(*) > 1
  ) d;
  IF v_dupes <> 0 THEN
    RAISE EXCEPTION 'rollback of 20270315000010 refused: % (organization_id, platform) pair(s) hold more than one provider account', v_dupes;
  END IF;
END
$guard$;

ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_at_rest_chk;
ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_session_state_chk;
ALTER TABLE public.rpa_sessions DROP CONSTRAINT IF EXISTS rpa_sessions_reauth_reason_chk;

CREATE UNIQUE INDEX IF NOT EXISTS uq_rpa_sessions_org_platform
  ON public.rpa_sessions (organization_id, platform);
DROP INDEX IF EXISTS public.uq_rpa_sessions_org_platform_account;
DROP INDEX IF EXISTS public.uq_rpa_sessions_bound_account;

ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS provider_account_id;
ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS encryption_key_id;
ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS session_state;
ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS reauth_reason;
ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS revoked_at;
ALTER TABLE public.rpa_sessions DROP COLUMN IF EXISTS bound_by_user_id;

COMMENT ON TABLE public.rpa_sessions IS
  'Playwright storageState blobs per (org, platform). Seeded by the RPA '
  'auth bootstrapping flow; consumed by rpaSessionStore at task launch.';

DO $post$
BEGIN
  IF to_regclass('public.uq_rpa_sessions_org_platform') IS NULL
     OR to_regclass('public.uq_rpa_sessions_org_platform_account') IS NOT NULL
     OR to_regclass('public.uq_rpa_sessions_bound_account') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'rpa_sessions'
                   AND column_name IN ('provider_account_id', 'encryption_key_id', 'session_state', 'reauth_reason', 'revoked_at', 'bound_by_user_id'))
     OR EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.rpa_sessions'::regclass
                   AND conname IN ('rpa_sessions_at_rest_chk', 'rpa_sessions_session_state_chk', 'rpa_sessions_reauth_reason_chk')) THEN
    RAISE EXCEPTION 'rollback of 20270315000010 postcondition failed';
  END IF;
END
$post$;

COMMIT;
