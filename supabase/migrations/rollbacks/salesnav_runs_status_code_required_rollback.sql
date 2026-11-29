-- ROLLBACK for 20270315000060_salesnav_runs_status_code_required.sql (NOT APPLIED ANYWHERE as of 2026-11-29).
--
-- Drops the one constraint the forward file added. No data changes and nothing is lost: the constraint only forbids
-- a NULL status_code under a status that requires one. 073's (and 020's) status_code pair CHECK, the other CHECKs,
-- the indexes and the grants are untouched (postcondition). Order-independent of 020's rollback; by convention run
-- this one first (reverse apply order). After it, the NULL hole of D7 is open again: application writers still refuse
-- NULL (contracts/MIGRATION-GRAPH.md section 5), only direct SQL could write one.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN
    RAISE EXCEPTION 'SCR rollback: public.salesnav_extraction_runs is missing - nothing this rollback can reason about';
  END IF;
  PERFORM set_config('scr_rb.pairs_md5', COALESCE((SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint
                       WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                         AND conname = 'salesnav_extraction_runs_status_code'), '<none>'), true);
END
$pre$;

ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code_required;

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
              AND conname = 'salesnav_extraction_runs_status_code_required') THEN
    RAISE EXCEPTION 'SCR rollback postcondition: salesnav_extraction_runs_status_code_required still present';
  END IF;
  IF COALESCE((SELECT md5(pg_get_constraintdef(oid)) FROM pg_constraint
                WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code'), '<none>')
     IS DISTINCT FROM current_setting('scr_rb.pairs_md5', true) THEN
    RAISE EXCEPTION 'SCR rollback postcondition: the 073/020 status_code CHECK changed';
  END IF;
END
$post$;

COMMIT;
