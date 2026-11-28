-- ROLLBACK for 20270315000020_salesnav_run_lease_fencing.sql (NOT APPLIED ANYWHERE as of 2026-11-28).
--
-- Drops the seven lease functions, the two internal functions, the fence trigger, the eleven CHECKs and the eleven
-- columns. Run rows are KEPT (073 is untouched); lease, uncertain-page and engine-selection state is LOST.
--
-- REFUSES while any OPEN run is leased or awaits reconciliation: dropping the generation then would let a stale
-- engine write again (the fence would be gone while an engine still believes it holds a run). Stop the engines,
-- let leases lapse or release them, and reconcile unknown/response_lost runs first. Review 2 S4-9: it also refuses a
-- lease-managed RUNNING run with a page reserved - under a live OR a LAPSED lease: the page may have been read, and
-- after the rollback nothing would remember that (the pre-lease code would simply re-issue it). Close or reconcile
-- such runs first (a claim by another instance, or a handoff, closes them unknown/response_lost). A paused run with
-- an uncertain page (S4-2) awaits reconciliation too; a FINAL run's uncertain page is informational and does not block. The application code that
-- presents lease generations (store.ts / loop.ts / runLease.ts) must be reverted BEFORE this runs, or every
-- reserve and page record fails closed (the columns it filters on no longer exist).

BEGIN;

DO $guard$
DECLARE v_n integer;
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
              AND attname = 'lease_owner' AND NOT attisdropped) THEN
    EXECUTE 'SELECT count(*) FROM public.salesnav_extraction_runs
              WHERE (lease_owner IS NOT NULL AND lease_expires_at > now()
                     AND status IN (''queued'', ''running'', ''paused_daily_cap'', ''auth_expired''))
                 OR (status = ''running'' AND pending_page_index IS NOT NULL AND lease_generation > 0)
                 OR (uncertain_page_index IS NOT NULL
                     AND (status IN (''paused_daily_cap'', ''auth_expired'')
                          OR (status = ''unknown'' AND status_code = ''response_lost'')))' INTO v_n;
    IF v_n > 0 THEN
      RAISE EXCEPTION 'SRL rollback refused: % run(s) hold a live lease, have a page reserved under a lease, or await reconciliation', v_n;
    END IF;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.salesnav_run_select_engine(uuid, uuid, text, text, text);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_stop_not_attempted(uuid, uuid, text, bigint, integer, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint);
-- (the pre-review-3 five-argument signature, in case a draft of this file was replayed somewhere throwaway)
DROP FUNCTION IF EXISTS public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_handoff(uuid, uuid, bigint, text, text, text, integer);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_release(uuid, uuid, text, bigint);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_renew(uuid, uuid, text, bigint, integer);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_claim(uuid, uuid, text, text, integer);
DROP FUNCTION IF EXISTS public.salesnav_run_lease_close_uncertain(uuid);
DROP TRIGGER IF EXISTS salesnav_extraction_runs_lease_fence ON public.salesnav_extraction_runs;
DROP FUNCTION IF EXISTS public.salesnav_run_lease_fence_guard();

ALTER TABLE public.salesnav_extraction_runs
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_reconcile_record,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_reconcile_resolution,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_intervention_not_running,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_engine_selection_pair,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_engine_selection_detail,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_engine_selection_reason,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_uncertain_page,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_lease_generation_nonneg,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_lease_owner_engine,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_lease_pair,
  DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_lease_owner_shape;

ALTER TABLE public.salesnav_extraction_runs
  DROP COLUMN IF EXISTS page_submit_claimed_at,
  DROP COLUMN IF EXISTS reconciled_page_index,
  DROP COLUMN IF EXISTS reconcile_resolution,
  DROP COLUMN IF EXISTS reconciled_at,
  DROP COLUMN IF EXISTS reconciled_by,
  DROP COLUMN IF EXISTS engine_selected_at,
  DROP COLUMN IF EXISTS engine_selection_detail,
  DROP COLUMN IF EXISTS engine_selection_reason,
  DROP COLUMN IF EXISTS uncertain_page_index,
  DROP COLUMN IF EXISTS lease_expires_at,
  DROP COLUMN IF EXISTS lease_generation,
  DROP COLUMN IF EXISTS lease_owner;

-- review 2 S4-8 / review 3 R3-6: give service_role back the TABLE-level UPDATE and INSERT 073 granted (the forward
-- migration replaced them with column grants; a table-level REVOKE also clears those)
REVOKE UPDATE, INSERT ON TABLE public.salesnav_extraction_runs FROM service_role;
GRANT UPDATE, INSERT ON TABLE public.salesnav_extraction_runs TO service_role;

DO $verify$
BEGIN
  IF NOT has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'INSERT') THEN
    RAISE EXCEPTION 'SRL rollback postcondition: service_role must hold 073''s table-level UPDATE and INSERT again';
  END IF;
  IF to_regprocedure('public.salesnav_run_lease_claim(uuid, uuid, text, text, integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'SRL rollback postcondition: salesnav_run_lease_claim still exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname IN ('salesnav_run_lease_claim', 'salesnav_run_lease_renew',
                'salesnav_run_lease_release', 'salesnav_run_lease_handoff', 'salesnav_run_lease_reconcile',
                'salesnav_run_lease_stop_not_attempted', 'salesnav_run_select_engine', 'salesnav_run_lease_close_uncertain',
                'salesnav_run_lease_fence_guard')) THEN
    RAISE EXCEPTION 'SRL rollback postcondition: a run lease function still exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
              AND attname IN ('lease_owner', 'lease_generation', 'lease_expires_at', 'uncertain_page_index',
                              'engine_selection_reason', 'engine_selection_detail', 'engine_selected_at',
                              'reconciled_by', 'reconciled_at', 'reconcile_resolution', 'reconciled_page_index',
                              'page_submit_claimed_at')
              AND NOT attisdropped) THEN
    RAISE EXCEPTION 'SRL rollback postcondition: a lease column still exists';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code') THEN
    RAISE EXCEPTION 'SRL rollback postcondition: the 073 status/code CHECK must survive the rollback';
  END IF;
END
$verify$;

COMMIT;
