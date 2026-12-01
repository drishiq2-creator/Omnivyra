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
--
-- Workstream D: restores 073's EXACT salesnav_extraction_runs_status_code and _closed_at CHECKs and 073's
-- one-open-run-per-member index (the forward file widened them for 'paused_engine_unavailable'). REFUSES while ANY run
-- is in 'paused_engine_unavailable': 073 cannot represent it. Resume or cancel those runs first (the application code
-- that writes the status must be reverted before that, or new ones keep appearing). QA I-1 (owner rule D3): a
-- reconcile 'confirmed_not_sent' of an unknown/response_lost run now REOPENS it in paused_engine_unavailable /
-- lease_unconfirmed (never 'running'), so reconciling such runs before this rollback leaves them in that status -
-- they too must be resumed (by the customer) or cancelled first; a paused run's reconcile ('cleared') keeps it paused.

BEGIN;

DO $order_guard$
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN RETURN; END IF;
  -- Agent F 080 review (B80-4, 2026-11-29): 20270315000080 (Agent B) requires this file's objects AND relies on its
  -- column-level grants (service_role INSERT-only on the submission identity). Rolled back underneath it, this file's
  -- table-level re-GRANT would silently give service_role UPDATE on those immutable columns (proven on local PG17).
  -- Roll 080 back FIRST (reverse apply order), as 073 refuses while 074 exists.
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
              AND attname = 'submission_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'SRL rollback refused: 20270315000080 (submission identity) is still applied - roll it back first';
  END IF;
END
$order_guard$;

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
  SELECT count(*) INTO v_n FROM public.salesnav_extraction_runs WHERE status = 'paused_engine_unavailable';
  IF v_n > 0 THEN
    RAISE EXCEPTION 'SRL rollback refused: % run(s) are paused_engine_unavailable (073 cannot represent the status) - resume or cancel them first', v_n;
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

-- Workstream D: 073's exact (status, code) CHECK, closed_at CHECK and open-run index (as 20270217000073 defines them)
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_status_code CHECK (
       (status IN ('queued', 'running') AND status_code IS NULL)
    OR (status = 'paused_daily_cap' AND status_code = 'daily_cap')
    OR (status = 'auth_expired'     AND status_code IN ('logged_out', 'checkpoint'))
    OR (status = 'completed'        AND status_code IN ('no_next_page', 'empty_first_page'))
    OR (status = 'rate_limited'     AND status_code IN ('site_rate_limit', 'vendor_rate_limit'))
    OR (status = 'refused'          AND status_code IN ('gate_closed', 'url_not_allowed', 'member_unresolved',
                                                        'member_mismatch', 'quota_unreadable',
                                                        'reader_version_unsupported'))
    OR (status = 'failed'           AND status_code IN ('dom_changed', 'vendor_error', 'transport_error', 'internal_error'))
    OR (status = 'cancelled'        AND status_code = 'user_cancelled')
    OR (status = 'unknown'          AND status_code IN ('page_unconfirmed', 'structure_unrecognised',
                                                        'next_page_unreadable', 'page_position_mismatch',
                                                        'page_repeated', 'run_stale', 'response_lost'))
  );
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_closed_at;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_closed_at CHECK (
    (status IN ('queued', 'running', 'paused_daily_cap', 'auth_expired')) = (closed_at IS NULL));
DROP INDEX IF EXISTS public.salesnav_extraction_runs_one_open_per_member;
CREATE UNIQUE INDEX IF NOT EXISTS salesnav_extraction_runs_one_open_per_member
  ON public.salesnav_extraction_runs (member_id)
  WHERE status IN ('queued', 'running', 'paused_daily_cap', 'auth_expired');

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
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
              AND conname IN ('salesnav_extraction_runs_status_code', 'salesnav_extraction_runs_closed_at')
              AND pg_get_constraintdef(oid) LIKE '%paused_engine_unavailable%')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                     AND conname = 'salesnav_extraction_runs_closed_at') THEN
    RAISE EXCEPTION 'SRL rollback postcondition: 073''s status/code and closed_at CHECKs must be restored exactly';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'salesnav_extraction_runs'
                  AND indexname = 'salesnav_extraction_runs_one_open_per_member'
                  AND indexdef LIKE 'CREATE UNIQUE INDEX%(member_id) WHERE%'
                  AND indexdef NOT LIKE '%paused_engine_unavailable%') THEN
    RAISE EXCEPTION 'SRL rollback postcondition: 073''s one-open-run-per-member index must be restored';
  END IF;
END
$verify$;

COMMIT;
