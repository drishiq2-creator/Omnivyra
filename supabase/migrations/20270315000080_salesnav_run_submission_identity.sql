-- ============================================================================
-- salesnav_extraction_runs: submission identity for Control Tower idempotency
-- (version 20270315000080)
-- prepared 2026-11-29 (Runtime Control Tower, Agent B) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY. Every Sales Navigator run is created by ONE function,
-- submitSalesNavExtraction (backend/services/automationControlPlane/
-- salesNavEngineSelection.ts), for the manual route, the legacy POST /runs and
-- the 'browser_extraction' workflow step (docs/automation-control-plane/
-- contracts/WORKFLOW-SUBMISSION.md). A retried workflow step must get the SAME
-- run - also after that run ENDED. The only existing uniqueness is 073's
-- partial index "one open run per member", which disappears when a run closes,
-- so a retry after completion would start a second extraction. This adds the
-- submission identity to the EXISTING job record. No new table.
--
-- WHAT CHANGES (additive; 073 and 020 are not edited)
--   1. Nullable columns: submission_key, submission_source, execution_mode,
--      workflow_execution_id, workflow_step_id. NULL on every existing row
--      (no rewrite: ADD COLUMN without a default is metadata-only).
--   2. CHECKs (added NOT VALID, then VALIDATEd - every existing row is NULL):
--      key shape '(wf|mn):<64 hex>' (a hash; no user, member or URL data),
--      closed source / mode sets, bounded workflow ids, and "a workflow
--      submission always carries its key and both workflow ids".
--   3. UNIQUE INDEX (organization_id, submission_key) WHERE submission_key IS
--      NOT NULL - over EVERY status, terminal included (that is the point).
--   4. Grants: service_role gets column-level INSERT on the five columns
--      (20270315000020 left it only column-level INSERT/UPDATE on this table, so
--      a new column has NO write privilege until granted - rule SNRUNS-GRANT).
--      UPDATE is deliberately NOT granted: the submission identity is written
--      once, at insert (store.startSalesNavRun), and never changes. Nothing is
--      granted to anon/authenticated; RLS and its single service_role policy are
--      untouched (073: zero client grants).
--   5. Postconditions (count-only messages).
--
-- LIVE TABLE. 073/074/075 are APPLIED in Production (release record
-- SALESNAV-073-075). Every statement runs under lock_timeout and
-- statement_timeout and is idempotent (IF NOT EXISTS / DROP ... IF EXISTS).
-- The unique index is built in the transaction (CONCURRENTLY cannot run in
-- one); the table is small (one row per extraction run) and lock_timeout
-- bounds the wait for the lock.
--
-- DEPLOY ORDER. Requires 073 and 20270315000020 (the code that reads these
-- columns also needs 020). The code tolerates the columns being absent for a
-- submission WITHOUT a key (manual, no Idempotency-Key header): it inserts
-- without them. A KEYED submission (every workflow step) is refused
-- 'idempotency_unavailable' (retryable, nothing created) until this is applied.
-- Rollback: rollbacks/salesnav_run_submission_identity_rollback.sql.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN
    RAISE EXCEPTION 'SRSI preflight: public.salesnav_extraction_runs (073) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'salesnav_extraction_runs'
                    AND column_name = 'engine_selection_reason') THEN
    RAISE EXCEPTION 'SRSI preflight: 20270315000020 (engine_selection_reason) is not applied - apply it first';
  END IF;
END
$preflight$;

-- snruns-grant-ok: INSERT (submission_key) is granted to service_role below; UPDATE is withheld ON PURPOSE (immutable submission identity)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS submission_key text NULL;
-- snruns-grant-ok: INSERT (submission_source) is granted to service_role below; UPDATE is withheld ON PURPOSE (immutable submission identity)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS submission_source text NULL;
-- snruns-grant-ok: INSERT (execution_mode) is granted to service_role below; UPDATE is withheld ON PURPOSE (immutable submission identity)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS execution_mode text NULL;
-- snruns-grant-ok: INSERT (workflow_execution_id) is granted to service_role below; UPDATE is withheld ON PURPOSE (immutable submission identity)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS workflow_execution_id text NULL;
-- snruns-grant-ok: INSERT (workflow_step_id) is granted to service_role below; UPDATE is withheld ON PURPOSE (immutable submission identity)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS workflow_step_id text NULL;

ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_submission_key_shape;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_submission_key_shape
  CHECK (submission_key IS NULL OR submission_key ~ '^(wf|mn):[0-9a-f]{64}$') NOT VALID;

ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_submission_source;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_submission_source
  CHECK (submission_source IS NULL OR submission_source IN ('manual', 'workflow')) NOT VALID;

ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_execution_mode;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_execution_mode
  CHECK (execution_mode IS NULL OR execution_mode IN ('interactive', 'unattended')) NOT VALID;

ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_workflow_ids;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_workflow_ids
  CHECK (
        (workflow_execution_id IS NULL OR length(workflow_execution_id) BETWEEN 1 AND 200)
    AND (workflow_step_id IS NULL OR length(workflow_step_id) BETWEEN 1 AND 200)
    AND ((submission_source IS NOT DISTINCT FROM 'workflow')
         = (workflow_execution_id IS NOT NULL AND workflow_step_id IS NOT NULL AND submission_key IS NOT NULL))
  ) NOT VALID;

ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_submission_key_shape;
ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_submission_source;
ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_execution_mode;
ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_workflow_ids;

-- LIVE TABLE (F review B80-3): built under this transaction's lock_timeout (5s) / statement_timeout (60s); it holds a
-- SHARE lock (writes wait) for the build. BEFORE APPLY, check the table's size through the D4 plan's read-only path
-- (docs/automation-control-plane/D4-production-read-plan.md: pg_total_relation_size + row count, read-only) - if it is
-- not small, apply in a low-traffic window. Not run by this migration's author.
CREATE UNIQUE INDEX IF NOT EXISTS salesnav_extraction_runs_submission_key_uq
  ON public.salesnav_extraction_runs USING btree (organization_id, submission_key)
  WHERE submission_key IS NOT NULL;

GRANT INSERT (submission_key, submission_source, execution_mode, workflow_execution_id, workflow_step_id)
  ON TABLE public.salesnav_extraction_runs TO service_role;

COMMENT ON COLUMN public.salesnav_extraction_runs.submission_key IS
  'Control Tower idempotency key: <wf|mn>:sha256(organization|source|caller key). A hash only - no user, member or URL. Unique per company over every status (a retried submission returns the same run, also after it ended).';
COMMENT ON COLUMN public.salesnav_extraction_runs.submission_source IS
  'Who submitted the run: manual (a person, web app) or workflow (an orchestration step). NULL = before 20270315000080.';
COMMENT ON COLUMN public.salesnav_extraction_runs.execution_mode IS
  'The execution policy the run was selected under: interactive (manual only) or unattended. NULL = before 20270315000080.';
COMMENT ON COLUMN public.salesnav_extraction_runs.workflow_execution_id IS
  'thread_runtime execution id of the submitting workflow (source workflow only). Reported back; never an input to execution.';
COMMENT ON COLUMN public.salesnav_extraction_runs.workflow_step_id IS
  'The submitting workflow step id (stable across retries; source workflow only).';

DO $verify$
DECLARE
  v_n int;
  c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['submission_key', 'submission_source', 'execution_mode', 'workflow_execution_id', 'workflow_step_id'] LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'salesnav_extraction_runs'
                      AND column_name = c AND data_type = 'text' AND is_nullable = 'YES') THEN
      RAISE EXCEPTION 'SRSI postcondition: salesnav_extraction_runs.% must exist as nullable text', c;
    END IF;
  END LOOP;

  SELECT count(*) INTO v_n FROM pg_constraint
   WHERE conrelid = 'public.salesnav_extraction_runs'::regclass AND contype = 'c' AND convalidated
     AND conname IN ('salesnav_extraction_runs_submission_key_shape', 'salesnav_extraction_runs_submission_source',
                     'salesnav_extraction_runs_execution_mode', 'salesnav_extraction_runs_workflow_ids');
  IF v_n <> 4 THEN
    RAISE EXCEPTION 'SRSI postcondition: expected 4 validated submission CHECKs, found %', v_n;
  END IF;

  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'salesnav_extraction_runs'
     AND indexname = 'salesnav_extraction_runs_submission_key_uq'
     AND indexdef LIKE 'CREATE UNIQUE INDEX%(organization_id, submission_key) WHERE (submission_key IS NOT NULL)';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SRSI postcondition: the submission-key unique index is missing or not exactly (organization_id, submission_key) WHERE submission_key IS NOT NULL';
  END IF;

  -- the one-open-run-per-member index (073/020) is untouched
  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'salesnav_extraction_runs'
     AND indexname = 'salesnav_extraction_runs_one_open_per_member';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SRSI postcondition: salesnav_extraction_runs_one_open_per_member must still exist';
  END IF;

  -- service_role may INSERT the five columns and may NOT UPDATE them (immutable identity)
  FOREACH c IN ARRAY ARRAY['submission_key', 'submission_source', 'execution_mode', 'workflow_execution_id', 'workflow_step_id'] LOOP
    IF NOT has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'INSERT') THEN
      RAISE EXCEPTION 'SRSI postcondition: service_role lacks INSERT on salesnav_extraction_runs.%', c;
    END IF;
    IF has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'UPDATE') THEN
      RAISE EXCEPTION 'SRSI postcondition: service_role must NOT be able to UPDATE salesnav_extraction_runs.% (immutable)', c;
    END IF;
  END LOOP;

  -- no client privilege on the table OR any of its columns (073: service_role only; F review B80-2: read the ACLs
  -- themselves - information_schema.role_table_grants does not prove PUBLIC/anon hold nothing). Grantee 0 = PUBLIC.
  SELECT count(*) INTO v_n FROM (
    SELECT (aclexplode(c.relacl)).grantee AS g FROM pg_class c WHERE c.oid = 'public.salesnav_extraction_runs'::regclass
    UNION ALL
    SELECT (aclexplode(a.attacl)).grantee FROM pg_attribute a
     WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
  ) x
   WHERE x.g = 0 OR x.g IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'));
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'SRSI postcondition: salesnav_extraction_runs has % client (PUBLIC/anon/authenticated) ACL entr(y/ies); expected none', v_n;
  END IF;
  FOREACH c IN ARRAY ARRAY['submission_key', 'submission_source', 'execution_mode', 'workflow_execution_id', 'workflow_step_id'] LOOP
    IF has_column_privilege('anon', 'public.salesnav_extraction_runs', c, 'SELECT, INSERT, UPDATE, REFERENCES')
       OR has_column_privilege('authenticated', 'public.salesnav_extraction_runs', c, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'SRSI postcondition: a client role holds a privilege on salesnav_extraction_runs.%', c;
    END IF;
  END LOOP;

  RAISE NOTICE 'SRSI: 5 submission columns (service_role INSERT only), 4 validated CHECKs, 1 unique submission-key index; no client privileges.';
END
$verify$;

COMMIT;
