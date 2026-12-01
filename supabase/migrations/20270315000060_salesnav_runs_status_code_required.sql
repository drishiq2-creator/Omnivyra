-- ============================================================================
-- 20270315000060 salesnav_runs_status_code_required
-- prepared 2026-11-29 (Runtime Control Tower, Agent F; owner decision D7, design accepted in the ownership register)
-- NOT APPLIED ANYWHERE. Apply is its own owner ask. It ALTERs a table that IS LIVE IN PRODUCTION
-- (20270217000073, applied 2026-11-21, Sales Navigator on for the Omnivyra company).
-- ============================================================================
--
-- WHY (D7). 073's salesnav_extraction_runs_status_code is an OR of (status = X AND status_code IN (...)) pairs. For a
-- status that REQUIRES a code, a NULL code makes its pair TRUE AND NULL = NULL and every other pair FALSE, so the
-- whole CHECK is NULL - and a CHECK that evaluates to NULL PASSES. ('failed', NULL), ('completed', NULL),
-- ('paused_daily_cap', NULL) ... are admitted; 20270315000020 re-creates the same shape and so also admits
-- ('paused_engine_unavailable', NULL). The contract (backend/services/salesNav/contract.ts) gives a code to every
-- status except 'queued' and 'running' (SALESNAV_STATUS_CODES for the terminal ones, SALESNAV_PAUSE_CODES for the
-- resumable ones, incl. 020's paused_engine_unavailable); every application writer and SQL function already refuses
-- NULL (contracts/MIGRATION-GRAPH.md section 5) - this puts that rule into the database.
--
-- WHAT. ONE new, separately named CHECK:
--     salesnav_extraction_runs_status_code_required
--       CHECK (status IN ('queued', 'running') OR status_code IS NOT NULL)
--   * 073 is NOT edited and its CHECK is NOT replaced (073 is applied; 020 DROPs/re-ADDs that name, and its rollback
--     restores 073's exact text - a third definition of the same name would fight both). This constraint composes
--     with either shape: 073 / 020 keep the (status, code) PAIRS closed, this one forbids the NULL.
--   * Added NOT VALID (ACCESS EXCLUSIVE for an instant, no scan): every NEW write is enforced at once.
--   * VALIDATED here only when NO existing row violates it (SHARE UPDATE EXCLUSIVE scan of a small table). If any
--     row violates it the constraint is left NOT VALID and a NOTICE names the COUNT only: those rows are remediated
--     one by one from evidence (an owner-approved data correction, never a placeholder code), and the separate
--     20270315000061 (allocated to Agent F for exactly this) validates afterwards.
--   * No placeholder code, no status vocabulary change, no grant change, no data change.
--
-- IDEMPOTENT. Re-running: the constraint already exists with this definition -> not re-added; validated only if it is
-- still NOT VALID and nothing violates it. A constraint of this NAME with ANY other definition REFUSES (drift).
--
-- ROLLBACK: rollbacks/salesnav_runs_status_code_required_rollback.sql (DROP CONSTRAINT; no data is lost - the
-- constraint only forbids new NULLs). Independent of 020's rollback; by convention roll 060 back first.
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $preflight$
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN
    RAISE EXCEPTION 'SCR preflight: public.salesnav_extraction_runs (20270217000073) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code' AND contype = 'c') THEN
    RAISE EXCEPTION 'SCR preflight: the 073 status/code CHECK is missing - refusing to build on an unknown shape';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
              AND conname = 'salesnav_extraction_runs_status_code_required'
              AND pg_get_constraintdef(oid) NOT IN (
                'CHECK (((status = ANY (ARRAY[''queued''::text, ''running''::text])) OR (status_code IS NOT NULL)))',
                'CHECK (((status = ANY (ARRAY[''queued''::text, ''running''::text])) OR (status_code IS NOT NULL))) NOT VALID')) THEN
    RAISE EXCEPTION 'SCR preflight: salesnav_extraction_runs_status_code_required exists with another definition (drift) - reconcile first';
  END IF;
  -- remember the 073 / 020 pair CHECK and the table ACL: the postcondition proves neither changed
  PERFORM set_config('scr.pairs_md5', (SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint
                       WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                         AND conname = 'salesnav_extraction_runs_status_code'), true);
  PERFORM set_config('scr.acl', COALESCE((SELECT relacl::text FROM pg_class
                       WHERE oid = 'public.salesnav_extraction_runs'::regclass), '<null>'), true);
END
$preflight$;

DO $add$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code_required') THEN
    ALTER TABLE public.salesnav_extraction_runs
      ADD CONSTRAINT salesnav_extraction_runs_status_code_required
      CHECK (status IN ('queued', 'running') OR status_code IS NOT NULL) NOT VALID;
  END IF;
END
$add$;

DO $validate$
DECLARE v_violators bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
              AND conname = 'salesnav_extraction_runs_status_code_required' AND NOT convalidated) THEN
    SELECT count(*) INTO v_violators FROM public.salesnav_extraction_runs
     WHERE status NOT IN ('queued', 'running') AND status_code IS NULL;
    IF v_violators = 0 THEN
      ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_status_code_required;
    ELSE
      RAISE NOTICE 'SCR: % existing run(s) carry a NULL code under a status that requires one - constraint left NOT VALID (new writes are enforced); remediate from evidence, then apply 20270315000061', v_violators;
    END IF;
  END IF;
END
$validate$;

-- POSTCONDITIONS ---------------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_def text; v_valid boolean; v_violators bigint;
BEGIN
  SELECT pg_get_constraintdef(oid), convalidated INTO v_def, v_valid FROM pg_constraint
   WHERE conrelid = 'public.salesnav_extraction_runs'::regclass AND conname = 'salesnav_extraction_runs_status_code_required'
     AND contype = 'c';
  IF v_def IS NULL THEN RAISE EXCEPTION 'SCR postcondition: salesnav_extraction_runs_status_code_required is missing'; END IF;
  IF v_def NOT IN ('CHECK (((status = ANY (ARRAY[''queued''::text, ''running''::text])) OR (status_code IS NOT NULL)))',
                   'CHECK (((status = ANY (ARRAY[''queued''::text, ''running''::text])) OR (status_code IS NOT NULL))) NOT VALID') THEN
    RAISE EXCEPTION 'SCR postcondition: unexpected definition %', v_def;
  END IF;
  SELECT count(*) INTO v_violators FROM public.salesnav_extraction_runs
   WHERE status NOT IN ('queued', 'running') AND status_code IS NULL;
  IF v_valid IS DISTINCT FROM (v_violators = 0) THEN
    RAISE EXCEPTION 'SCR postcondition: validated = % but % violating row(s)', v_valid, v_violators;
  END IF;
  IF (SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint
       WHERE conrelid = 'public.salesnav_extraction_runs'::regclass AND conname = 'salesnav_extraction_runs_status_code')
     IS DISTINCT FROM current_setting('scr.pairs_md5', true) THEN
    RAISE EXCEPTION 'SCR postcondition: the 073/020 status_code CHECK changed';
  END IF;
  IF COALESCE((SELECT relacl::text FROM pg_class WHERE oid = 'public.salesnav_extraction_runs'::regclass), '<null>')
     IS DISTINCT FROM current_setting('scr.acl', true) THEN
    RAISE EXCEPTION 'SCR postcondition: the table ACL changed';
  END IF;
  RAISE NOTICE 'SCR: salesnav_extraction_runs_status_code_required present (validated = %); 073/020 pair CHECK and ACL unchanged.', v_valid;
END
$verify$;

COMMIT;
