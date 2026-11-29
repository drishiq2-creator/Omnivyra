-- Rollback for 20270315000080_salesnav_run_submission_identity.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added. LOSES DATA: the submission identity of every run (which workflow step
-- submitted it, its idempotency key, its execution mode). Runs themselves are kept.
-- After a rollback a retried workflow step can no longer be matched to its run: run it only with the code rolled back
-- or tolerant (it is: a keyed submission is refused 'idempotency_unavailable' - nothing created - and a key-less one
-- inserts without the columns).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP INDEX IF EXISTS public.salesnav_extraction_runs_submission_key_uq;
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_workflow_ids;
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_execution_mode;
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_submission_source;
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_submission_key_shape;
ALTER TABLE public.salesnav_extraction_runs DROP COLUMN IF EXISTS workflow_step_id;
ALTER TABLE public.salesnav_extraction_runs DROP COLUMN IF EXISTS workflow_execution_id;
ALTER TABLE public.salesnav_extraction_runs DROP COLUMN IF EXISTS execution_mode;
ALTER TABLE public.salesnav_extraction_runs DROP COLUMN IF EXISTS submission_source;
ALTER TABLE public.salesnav_extraction_runs DROP COLUMN IF EXISTS submission_key;
DO $verify$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'salesnav_extraction_runs'
                AND column_name IN ('submission_key', 'submission_source', 'execution_mode', 'workflow_execution_id', 'workflow_step_id')) THEN
    RAISE EXCEPTION 'SRSI rollback: a submission column is still present';
  END IF;
  IF to_regclass('public.salesnav_extraction_runs_submission_key_uq') IS NOT NULL THEN
    RAISE EXCEPTION 'SRSI rollback: the submission-key index is still present';
  END IF;
  IF to_regclass('public.salesnav_extraction_runs_one_open_per_member') IS NULL THEN
    RAISE EXCEPTION 'SRSI rollback: the one-open-run-per-member index (073/020) must not be touched';
  END IF;
END
$verify$;
COMMIT;
