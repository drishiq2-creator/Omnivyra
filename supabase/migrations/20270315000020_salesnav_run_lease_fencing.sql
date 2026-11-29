-- ============================================================================
-- 20270315000020 salesnav_run_lease_fencing
-- prepared 2026-11-28 (owner 11-28, Workstream 4 Control Plane, first shared integration milestone)
-- NOT APPLIED ANYWHERE. Apply is its own owner ask, after 20270217000073 (it ALTERs that table).
-- ============================================================================
--
-- WHAT. An atomic RUN-LEVEL LEASE with FENCING on the ONE canonical job record, salesnav_extraction_runs (073).
-- No second job table, queue, scheduler or session registry. The engine that holds a run is still 073's
-- active_route ('extension' | 'rpa'); this adds WHICH INSTANCE of that engine holds it, until when, and a
-- monotonically increasing fencing generation:
--
--   lease_owner          the engine INSTANCE: 'ext:<hash of the extension session>' or 'wkr:<worker id>'
--   lease_generation     bigint, +1 on every change of holder (claim, handoff, release, uncertain close,
--                        reconcile, engine selection) - never decreases (trigger)
--   lease_expires_at     set exactly when lease_owner is set
--   uncertain_page_index the page whose /next reservation was outstanding when the lease LAPSED, or when a
--                        lease-managed run was paused / closed / stale-closed with it outstanding (review 2 S4-2):
--                        the page may have been read. Cleared only by reconciliation.
--   engine_selection_*   the Control Plane's recorded choice of engine and why (closed set)
--   reconciled_*         review 2 S4-7: WHO decided the last reconciliation, WHEN, WHICH resolution, for WHICH page
--                        (reconciled_by / reconciled_at / reconcile_resolution / reconciled_page_index; all or none)
--   page_submit_claimed_at  review 4 F-4: the single-flight claim of the outstanding reservation's /pages submission
--                        (loop.submitPage claims it before screening + ingesting, the page record clears it). NOT a
--                        lease column: the application writes it (service_role UPDATE / INSERT like every other column).
--
-- RULES (each enforced in SQL below, tested in backend/tests/realschema/salesnav_run_lease.test.ts):
--   * every reserve (POST /runs/:id/next -> markPendingReservation) and every page record (POST /pages ->
--     recordSalesNavPage) is a guarded UPDATE that names the presented (lease_owner, lease_generation); a writer
--     holding an older generation matches no row (fenced). The store adds the predicate; these functions are the
--     only writers of the lease columns - ENFORCED (review 2 S4-8): service_role keeps UPDATE on every other column
--     of the table but not on the eleven lease / selection / reconciliation columns (section 11a), so a direct table
--     UPDATE of them by the application role is refused (42501) - and (review 3 R3-6) the same for INSERT: a new run
--     can only take their defaults (no lease, generation 0); the SECURITY DEFINER functions, owned by the
--     migration role, are unaffected. No application code writes these columns directly (checked by grep at
--     review 2: backend/, lib/, pages/ write them only through runLease.ts -> these functions).
--   * renew never resurrects a lapsed lease: an expired lease cannot be renewed, the engine must stop.
--   * review 2 S4-4: claim, re-claim and renew are ACTIVITY (last_activity_at = now()): the lazy stale close
--     (store.startSalesNavRun, SALESNAV_RUN_STALE_SECONDS 120) keys on last_activity_at, and the TTL the app uses
--     (runLease.SALESNAV_RUN_LEASE_TTL_SECONDS 110) is shorter than that window, so a run whose lease is live is
--     never stale. A re-claim by the SAME owner while its lease is live is a renew (already_held), never a close.
--   * an EXPIRED lease does NOT prove the previous engine did not read: a run whose lease lapsed with a /next
--     reservation outstanding is closed 'unknown' / 'response_lost' (EXISTING status + code - no new status),
--     with uncertain_page_index recording the page, and is NEVER handed to another engine by claim or handoff.
--     Only salesnav_run_lease_reconcile, with an actor and the explicit resolution 'confirmed_not_sent'
--     (the shared execution-safety vocabulary, communityAiPersistedStatus.ts), reopens it - and (owner rule D3, QA I-1)
--     it reopens it PAUSED (paused_engine_unavailable / lease_unconfirmed), never 'running': an operator's resolution
--     must not trigger another read by itself. Only the customer's resume (resumeExtraction: governance + entitlement
--     re-checked through the Control Tower) or a Control Tower re-selection executes it again.
--   * a run with NO outstanding reservation and a lapsed (or no) lease is handed off atomically: one row lock,
--     a compare-and-set on the generation the caller observed, generation + 1.
--   * review 2 S4-2: a PAUSE or CLOSE of a lease-managed run that clears an outstanding reservation without the page
--     being recorded (any writer: the store's pause / close / Cancel / lazy stale close) records that page in
--     uncertain_page_index (trigger, below). A paused run with an uncertain page cannot be resumed (the CHECK refuses
--     running + uncertain page; the store says reconciliation_required) until salesnav_run_lease_reconcile decides:
--     confirmed_not_sent clears it (the run stays paused, resumable), outcome_unknown closes it unknown/response_lost.
--     A stale close of such a run is unknown/response_lost (not run_stale): the lease lapsed with the page reserved.
--   * review 3 R3-3 (wire contract W3): the LIVE holder may stop (auth_expired pause, or a route-reportable close) with
--     its outstanding reservation 'not_attempted' (it proves it never navigated to the page, e.g. a login wall seen
--     before navigation): salesnav_run_lease_stop_not_attempted releases the reservation AND the lease in one locked
--     update (generation + 1), so the page is NOT recorded as uncertain and a paused run stays resumable. Only the
--     live holder at its exact generation, for its exact reserved page; anything else changes nothing (the caller
--     falls back to the ordinary stop, i.e. uncertain - fail safe).
--   * review 3 R3-3: reconciliation is a compare-and-set on the generation the operator inspected
--     (p_expected_generation): a run that changed since is 'generation_mismatch' and nothing is written.
--   * Workstream D (2026-11-28): an ENGINE STOP is resumable. The live holder whose lease renewal could not be
--     confirmed before it opened the reserved page (or whose engine is going offline) pauses the run
--     'paused_engine_unavailable' (codes lease_unconfirmed | engine_offline) instead of closing it failed /
--     transport_error. With pageDisposition 'not_attempted' it goes through salesnav_run_lease_stop_not_attempted
--     (reservation + lease released, generation + 1, nothing uncertain): the run stays resumable. Without it, the
--     ordinary pause records the reserved page as uncertain (fence trigger) and resume waits for reconciliation.
--
-- STATUS VOCABULARY: ONE resumable status is added (Workstream D): 'paused_engine_unavailable' with the closed code
-- set ('lease_unconfirmed', 'engine_offline'). 073's CHECK may already be applied, so it is NOT edited there: section
-- 2b DROPs and re-ADDs 073's NAMED constraints salesnav_extraction_runs_status_code and _closed_at (073's exact pairs
-- plus the one new pair / open status) and rebuilds the one-open-run-per-member unique index with the new open status
-- (a paused run keeps its member's slot, like 073's two pauses). The rollback restores 073's exact definitions and
-- refuses while any run is in the new status. The only other transition added is the reconciliation reopen
-- unknown/response_lost -> paused_engine_unavailable / lease_unconfirmed (closed_at cleared, 073 CHECK holds; QA I-1,
-- owner rule D3: never straight to 'running'), which requires the recorded uncertain page and an actor.
--
-- SECURITY. Every callable function (seven): SECURITY DEFINER, SET search_path = public, pg_temp, REVOKE ALL FROM PUBLIC, anon,
-- authenticated, EXECUTE granted to service_role only; postconditions prove it both ways. The internal helper and
-- the trigger function are not executable by any client role or service_role.
--
-- ROLLBACK: rollbacks/salesnav_run_lease_fencing_rollback.sql (drops the functions, trigger, constraints and
-- columns; lease state is lost, run rows are kept).
-- ============================================================================

BEGIN;
-- K3 (Agent F, 2026-11-29): bound every lock wait and every statement, so an apply never queues behind live
-- traffic for long (ACCESS EXCLUSIVE waiters block every later reader). SET LOCAL ends with this transaction,
-- so re-running the file is unaffected (idempotence unchanged).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $preflight$
BEGIN
  IF to_regclass('public.salesnav_extraction_runs') IS NULL THEN
    RAISE EXCEPTION 'SRL preflight: public.salesnav_extraction_runs (20270217000073) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
                  AND attname = 'active_route' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'SRL preflight: salesnav_extraction_runs.active_route (the engine holder) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code') THEN
    RAISE EXCEPTION 'SRL preflight: the 073 status/code CHECK is missing - refusing to build on an unknown shape';
  END IF;
END
$preflight$;

-- 1. columns -------------------------------------------------------------------------------------------------------
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_owner text NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS uncertain_page_index integer NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS engine_selection_reason text NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS engine_selection_detail text NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS engine_selected_at timestamptz NULL;
-- review 2 S4-7: the reconciliation record (the last decision; the actor is the operator's user id)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS reconciled_by uuid NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS reconciled_at timestamptz NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS reconcile_resolution text NULL;
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS reconciled_page_index integer NULL;
-- review 4 F-4: single-flight /pages submission (two concurrent submissions of one reservation never both ingest)
ALTER TABLE public.salesnav_extraction_runs ADD COLUMN IF NOT EXISTS page_submit_claimed_at timestamptz NULL;

-- 2. constraints (guarded: re-running the file is a no-op) -----------------------------------------------------------
DO $srl_checks$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('salesnav_extraction_runs_lease_owner_shape',
     'lease_owner IS NULL OR lease_owner ~ ''^(ext|wkr):[A-Za-z0-9._-]{1,120}$'''),
    ('salesnav_extraction_runs_lease_pair',
     '(lease_owner IS NULL) = (lease_expires_at IS NULL)'),
    -- an extension instance can only hold an extension-held run, a worker only an rpa-held one; API runs never
    ('salesnav_extraction_runs_lease_owner_engine',
     'lease_owner IS NULL OR (active_route = ''extension'' AND lease_owner LIKE ''ext:%'') '
     || 'OR (active_route = ''rpa'' AND lease_owner LIKE ''wkr:%'')'),
    ('salesnav_extraction_runs_lease_generation_nonneg',
     'lease_generation >= 0'),
    -- review 2 S4-2: also on a pause (resume waits for reconciliation) and on a close (informational: final);
    -- never on a queued / running / completed run
    ('salesnav_extraction_runs_uncertain_page',
     'uncertain_page_index IS NULL OR (uncertain_page_index BETWEEN 0 AND 1000 AND ('
     || '(status = ''unknown'' AND status_code = ''response_lost'') '
     || 'OR status IN (''paused_daily_cap'', ''auth_expired'', ''paused_engine_unavailable'', '
     || '''cancelled'', ''refused'', ''failed'', ''rate_limited'')))'),
    ('salesnav_extraction_runs_engine_selection_reason',
     'engine_selection_reason IS NULL OR engine_selection_reason IN '
     || '(''extension_eligible'', ''playwright_eligible'', ''customer_intervention_required'')'),
    ('salesnav_extraction_runs_engine_selection_detail',
     -- (PostgreSQL regex repetition counts stop at 255: the length bound is a separate predicate)
     'engine_selection_detail IS NULL OR (engine_selection_detail ~ ''^[a-z0-9_:,]+$'' '
     || 'AND length(engine_selection_detail) <= 300)'),
    ('salesnav_extraction_runs_engine_selection_pair',
     '(engine_selection_reason IS NULL) = (engine_selected_at IS NULL)'),
    -- a run waiting for the customer is never 'running' (nothing may execute it)
    ('salesnav_extraction_runs_intervention_not_running',
     'engine_selection_reason IS DISTINCT FROM ''customer_intervention_required'' OR status <> ''running'''),
    -- review 2 S4-7: the reconciliation record is complete or absent, and names a known resolution
    ('salesnav_extraction_runs_reconcile_resolution',
     'reconcile_resolution IS NULL OR reconcile_resolution IN (''confirmed_not_sent'', ''outcome_unknown'')'),
    ('salesnav_extraction_runs_reconcile_record',
     '((reconciled_by IS NULL) = (reconciled_at IS NULL)) AND ((reconciled_by IS NULL) = (reconcile_resolution IS NULL)) '
     || 'AND ((reconciled_by IS NULL) = (reconciled_page_index IS NULL)) '
     || 'AND (reconciled_page_index IS NULL OR reconciled_page_index BETWEEN 0 AND 1000)')
  ) AS v(name, def) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                    AND conname = c.name) THEN
      EXECUTE format('ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT %I CHECK (%s)', c.name, c.def);
    END IF;
  END LOOP;
END
$srl_checks$;

-- 2b. Workstream D: the resumable ENGINE STOP status (073's named CHECKs + open-run index, widened by DROP/ADD) -----
--     Re-running is a no-op in effect (the same definitions are re-created). 073's original text is restored by the
--     rollback, byte-for-byte the same pairs.
ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code;
ALTER TABLE public.salesnav_extraction_runs ADD CONSTRAINT salesnav_extraction_runs_status_code CHECK (
       (status IN ('queued', 'running') AND status_code IS NULL)
    OR (status = 'paused_daily_cap' AND status_code = 'daily_cap')
    OR (status = 'auth_expired'     AND status_code IN ('logged_out', 'checkpoint'))
    OR (status = 'paused_engine_unavailable' AND status_code IN ('lease_unconfirmed', 'engine_offline'))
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
    (status IN ('queued', 'running', 'paused_daily_cap', 'auth_expired', 'paused_engine_unavailable')) = (closed_at IS NULL));
DROP INDEX IF EXISTS public.salesnav_extraction_runs_one_open_per_member;
CREATE UNIQUE INDEX IF NOT EXISTS salesnav_extraction_runs_one_open_per_member
  ON public.salesnav_extraction_runs (member_id)
  WHERE status IN ('queued', 'running', 'paused_daily_cap', 'auth_expired', 'paused_engine_unavailable');

-- 3. the fencing invariant, for EVERY writer (also a direct table UPDATE): the generation never decreases, and the
--    holder (instance or engine) never changes without a new generation. Review 2 S4-2: a reservation of a
--    lease-managed run cleared by a pause / close (not by the page record, which advances the position, and not by
--    a lease function, which bumps the generation and records the page itself) is recorded as uncertain.
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_fence_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.lease_generation < OLD.lease_generation THEN
    RAISE EXCEPTION 'salesnav run lease: generation may not decrease (% -> %)', OLD.lease_generation, NEW.lease_generation
      USING ERRCODE = '23514';
  END IF;
  IF (NEW.lease_owner IS DISTINCT FROM OLD.lease_owner OR NEW.active_route IS DISTINCT FROM OLD.active_route)
     AND NEW.lease_generation = OLD.lease_generation THEN
    RAISE EXCEPTION 'salesnav run lease: the holder changed without a new fencing generation'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.lease_generation > 0 AND NEW.lease_generation = OLD.lease_generation
     AND OLD.pending_page_index IS NOT NULL AND NEW.pending_page_index IS NULL
     AND NEW.next_page_index = OLD.next_page_index THEN
    IF NEW.status IN ('paused_daily_cap', 'auth_expired', 'paused_engine_unavailable', 'cancelled', 'refused', 'failed', 'rate_limited') THEN
      NEW.uncertain_page_index := OLD.pending_page_index;
    ELSIF NEW.status = 'unknown' AND NEW.status_code = 'run_stale' THEN
      NEW.status_code := 'response_lost';
      NEW.uncertain_page_index := OLD.pending_page_index;
    END IF;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.salesnav_run_lease_fence_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS salesnav_extraction_runs_lease_fence ON public.salesnav_extraction_runs;
CREATE TRIGGER salesnav_extraction_runs_lease_fence
  BEFORE UPDATE ON public.salesnav_extraction_runs
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_run_lease_fence_guard();

-- 4. internal: close a run whose reservation outlived its lease as unknown/response_lost (NOT callable by clients)
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_close_uncertain(p_run_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  UPDATE public.salesnav_extraction_runs
     SET status = 'unknown', status_code = 'response_lost', closed_at = now(), updated_at = now(),
         uncertain_page_index = pending_page_index, pending_page_index = NULL, pending_granted = NULL,
         lease_owner = NULL, lease_expires_at = NULL, lease_generation = lease_generation + 1
   WHERE id = p_run_id AND status = 'running' AND pending_page_index IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.salesnav_run_lease_close_uncertain(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 5. claim: the engine currently selected for the run (active_route) takes or re-takes the lease --------------------
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_claim(
  p_run_id uuid, p_organization_id uuid, p_engine text, p_owner text, p_ttl_seconds integer)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
  v_live boolean;
BEGIN
  IF p_engine IS NULL OR p_engine NOT IN ('extension', 'rpa') THEN
    RETURN QUERY SELECT 'engine_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_owner IS NULL OR p_owner !~ '^(ext|wkr):[A-Za-z0-9._-]{1,120}$'
     OR (p_engine = 'extension') <> (p_owner LIKE 'ext:%') THEN
    RETURN QUERY SELECT 'owner_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 10 AND 300 THEN
    RETURN QUERY SELECT 'ttl_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;

  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.active_route IS NULL THEN
    RETURN QUERY SELECT 'not_browser_run'::text, r.lease_generation, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.status <> 'running' THEN
    RETURN QUERY SELECT 'run_not_running'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.active_route <> p_engine THEN
    -- a different engine takes a run ONLY through salesnav_run_lease_handoff
    RETURN QUERY SELECT 'engine_not_selected'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;

  v_live := r.lease_owner IS NOT NULL AND r.lease_expires_at > now();
  IF v_live AND r.lease_owner = p_owner THEN
    -- the SAME owner, lease still live: a renew in place (S4-4) - even with its own reservation outstanding
    UPDATE public.salesnav_extraction_runs
       SET lease_expires_at = now() + make_interval(secs => p_ttl_seconds), updated_at = now(), last_activity_at = now()
     WHERE id = r.id;
    RETURN QUERY SELECT 'already_held'::text, r.lease_generation, now() + make_interval(secs => p_ttl_seconds), r.active_route;
    RETURN;
  END IF;
  IF v_live THEN
    RETURN QUERY SELECT 'held_by_other'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.pending_page_index IS NOT NULL THEN
    -- the lease lapsed (or never existed) with a page reserved: the page may have been read. Never reassigned.
    PERFORM public.salesnav_run_lease_close_uncertain(r.id);
    RETURN QUERY SELECT 'reconciliation_required'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route;
    RETURN;
  END IF;

  UPDATE public.salesnav_extraction_runs
     SET lease_owner = p_owner, lease_expires_at = now() + make_interval(secs => p_ttl_seconds),
         lease_generation = r.lease_generation + 1, updated_at = now(), last_activity_at = now()
   WHERE id = r.id;
  RETURN QUERY SELECT 'claimed'::text, r.lease_generation + 1, now() + make_interval(secs => p_ttl_seconds), r.active_route;
END
$$;

-- 6. renew: ONLY the live holder at the presented generation; a lapsed lease is never renewed ----------------------
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_renew(
  p_run_id uuid, p_organization_id uuid, p_owner text, p_generation bigint, p_ttl_seconds integer)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
BEGIN
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 10 AND 300 THEN
    RETURN QUERY SELECT 'ttl_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.lease_owner IS DISTINCT FROM p_owner OR p_generation IS NULL OR r.lease_generation <> p_generation THEN
    RETURN QUERY SELECT 'lease_lost'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.lease_expires_at <= now() THEN
    RETURN QUERY SELECT 'lease_expired'::text, r.lease_generation, r.lease_expires_at, r.active_route; RETURN;
  END IF;
  IF r.status <> 'running' THEN
    RETURN QUERY SELECT 'run_not_running'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  -- S4-4: a renew is activity - the stale close keys on last_activity_at
  UPDATE public.salesnav_extraction_runs
     SET lease_expires_at = now() + make_interval(secs => p_ttl_seconds), updated_at = now(), last_activity_at = now()
   WHERE id = r.id;
  RETURN QUERY SELECT 'renewed'::text, r.lease_generation, now() + make_interval(secs => p_ttl_seconds), r.active_route;
END
$$;

-- 7. release: the holder gives the lease back; refused while ITS reservation is outstanding ------------------------
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_release(
  p_run_id uuid, p_organization_id uuid, p_owner text, p_generation bigint)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.lease_owner IS DISTINCT FROM p_owner OR p_generation IS NULL OR r.lease_generation <> p_generation THEN
    RETURN QUERY SELECT 'not_holder'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.status = 'running' AND r.pending_page_index IS NOT NULL THEN
    -- releasing would hide a page that may be in flight: submit it (or report it unknown) first
    RETURN QUERY SELECT 'reservation_outstanding'::text, r.lease_generation, r.lease_expires_at, r.active_route; RETURN;
  END IF;
  UPDATE public.salesnav_extraction_runs
     SET lease_owner = NULL, lease_expires_at = NULL, lease_generation = r.lease_generation + 1, updated_at = now()
   WHERE id = r.id;
  RETURN QUERY SELECT 'released'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route;
END
$$;

-- 8. handoff: ATOMIC change of engine (and optionally instance), compare-and-set on the observed generation --------
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_handoff(
  p_run_id uuid, p_organization_id uuid, p_expected_generation bigint, p_from_owner text,
  p_to_engine text, p_to_owner text, p_ttl_seconds integer)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
  v_live boolean;
BEGIN
  IF p_to_engine IS NULL OR p_to_engine NOT IN ('extension', 'rpa') THEN
    RETURN QUERY SELECT 'engine_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_to_owner IS NOT NULL AND (p_to_owner !~ '^(ext|wkr):[A-Za-z0-9._-]{1,120}$'
     OR (p_to_engine = 'extension') <> (p_to_owner LIKE 'ext:%')) THEN
    RETURN QUERY SELECT 'owner_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_to_owner IS NOT NULL AND (p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 10 AND 300) THEN
    RETURN QUERY SELECT 'ttl_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;

  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.active_route IS NULL THEN
    RETURN QUERY SELECT 'not_browser_run'::text, r.lease_generation, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.status <> 'running' THEN
    RETURN QUERY SELECT 'run_not_running'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF p_expected_generation IS NULL OR r.lease_generation <> p_expected_generation THEN
    -- someone else changed the holder since the caller looked: the CAS loses, nothing changes
    RETURN QUERY SELECT 'generation_mismatch'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;

  v_live := r.lease_owner IS NOT NULL AND r.lease_expires_at > now();
  IF v_live AND r.lease_owner IS DISTINCT FROM p_from_owner THEN
    RETURN QUERY SELECT 'held_by_other'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.pending_page_index IS NOT NULL THEN
    IF v_live THEN
      RETURN QUERY SELECT 'reservation_outstanding'::text, r.lease_generation, r.lease_expires_at, r.active_route; RETURN;
    END IF;
    PERFORM public.salesnav_run_lease_close_uncertain(r.id);
    RETURN QUERY SELECT 'reconciliation_required'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route;
    RETURN;
  END IF;

  UPDATE public.salesnav_extraction_runs
     SET active_route = p_to_engine, lease_owner = p_to_owner,
         lease_expires_at = CASE WHEN p_to_owner IS NULL THEN NULL ELSE now() + make_interval(secs => p_ttl_seconds) END,
         lease_generation = r.lease_generation + 1, updated_at = now()
   WHERE id = r.id;
  RETURN QUERY SELECT 'handed_off'::text, r.lease_generation + 1,
    CASE WHEN p_to_owner IS NULL THEN NULL::timestamptz ELSE now() + make_interval(secs => p_ttl_seconds) END, p_to_engine;
END
$$;

-- 9. reconcile: the EXPLICIT decision about a page whose outcome is unknown --------------------------------------
--    unknown/response_lost:
--    'confirmed_not_sent'  an actor states the reserved page was provably NOT read: the run reopens at that page
--                          PAUSED (unknown -> paused_engine_unavailable / lease_unconfirmed), lease free, generation + 1
--                          (the cap already spent stays spent). QA I-1 / owner rule D3: an operator resolution never
--                          executes anything by itself - no engine claims a paused run (claim requires 'running'); the
--                          customer's resume (governance + entitlement re-checked) or a Control Tower re-selection does.
--    'outcome_unknown'     the run stays unknown/response_lost (recorded no-op answer).
--    paused (paused_daily_cap / auth_expired / paused_engine_unavailable) with an uncertain page (review 2 S4-2):
--    'confirmed_not_sent'  the uncertain page is cleared; the run stays paused and may be resumed ('cleared').
--    'outcome_unknown'     the page may have been read: the run closes unknown/response_lost ('closed_unknown').
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_reconcile(
  p_run_id uuid, p_organization_id uuid, p_actor uuid, p_page_index integer, p_resolution text,
  p_expected_generation bigint)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
BEGIN
  IF p_actor IS NULL THEN
    RETURN QUERY SELECT 'actor_required'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_resolution IS NULL OR p_resolution NOT IN ('confirmed_not_sent', 'outcome_unknown') THEN
    RETURN QUERY SELECT 'resolution_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_expected_generation IS NULL OR r.lease_generation <> p_expected_generation THEN
    -- review 3 R3-3: the run changed since the operator inspected it - decide again on what it is now
    RETURN QUERY SELECT 'generation_mismatch'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.uncertain_page_index IS NULL
     OR NOT ((r.status = 'unknown' AND r.status_code IS NOT DISTINCT FROM 'response_lost')
             OR r.status IN ('paused_daily_cap', 'auth_expired', 'paused_engine_unavailable')) THEN
    RETURN QUERY SELECT 'not_reconcilable'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF p_page_index IS NULL OR p_page_index <> r.uncertain_page_index THEN
    RETURN QUERY SELECT 'page_mismatch'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.status IN ('paused_daily_cap', 'auth_expired', 'paused_engine_unavailable') THEN
    IF p_resolution = 'outcome_unknown' THEN
      UPDATE public.salesnav_extraction_runs
         SET status = 'unknown', status_code = 'response_lost', closed_at = now(), retry_after_at = NULL,
             lease_owner = NULL, lease_expires_at = NULL, lease_generation = r.lease_generation + 1, updated_at = now(), reconciled_by = p_actor, reconciled_at = now(),
             reconcile_resolution = p_resolution, reconciled_page_index = r.uncertain_page_index
       WHERE id = r.id;
      RETURN QUERY SELECT 'closed_unknown'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route; RETURN;
    END IF;
    UPDATE public.salesnav_extraction_runs
       SET uncertain_page_index = NULL, lease_owner = NULL, lease_expires_at = NULL,
           lease_generation = r.lease_generation + 1, updated_at = now(), reconciled_by = p_actor, reconciled_at = now(),
             reconcile_resolution = p_resolution, reconciled_page_index = r.uncertain_page_index
     WHERE id = r.id;
    RETURN QUERY SELECT 'cleared'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF p_resolution = 'outcome_unknown' THEN
    -- the answer is recorded (S4-7), the run stays unknown/response_lost; the holder does not change (no generation)
    UPDATE public.salesnav_extraction_runs
       SET updated_at = now(), reconciled_by = p_actor, reconciled_at = now(),
             reconcile_resolution = p_resolution, reconciled_page_index = r.uncertain_page_index
     WHERE id = r.id;
    RETURN QUERY SELECT 'kept_unknown'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  BEGIN
    -- QA I-1 (owner rule D3): reopened PAUSED and resumable, never 'running' - nothing executes it until the customer
    -- resumes it through the Control Tower (or the Control Tower re-selects an engine)
    UPDATE public.salesnav_extraction_runs
       SET status = 'paused_engine_unavailable', status_code = 'lease_unconfirmed', closed_at = NULL,
           retry_after_at = NULL, uncertain_page_index = NULL,
           lease_owner = NULL, lease_expires_at = NULL, lease_generation = r.lease_generation + 1,
           updated_at = now(), last_activity_at = now(), reconciled_by = p_actor, reconciled_at = now(),
             reconcile_resolution = p_resolution, reconciled_page_index = r.uncertain_page_index
     WHERE id = r.id;
  EXCEPTION WHEN unique_violation THEN
    -- the member started another run meanwhile (073: one open run per member): this one stays unknown
    RETURN QUERY SELECT 'member_has_open_run'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END;
  RETURN QUERY SELECT 'reopened'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route;
END
$$;

-- 9b. review 3 R3-3 (wire contract W3): the LIVE holder stops with its reservation NOT ATTEMPTED ------------------
--     It never navigated to the reserved page (proved by the engine: a login wall / checkpoint seen before
--     navigation, a renew failure before navigation). One locked update: the run pauses (auth_expired, or Workstream
--     D's paused_engine_unavailable: the lease renewal was not confirmed before the page was opened) or closes
--     (a route-reportable terminal), the reservation is cleared, the lease is released and the generation bumped -
--     so the fence trigger does not record the page as uncertain (that branch is for a stop that keeps the
--     generation). The cap already consumed for the page stays spent (never refunded). Refused - nothing changes -
--     for anyone but the live holder at its exact generation and exact reserved page.
CREATE OR REPLACE FUNCTION public.salesnav_run_lease_stop_not_attempted(
  p_run_id uuid, p_organization_id uuid, p_owner text, p_generation bigint, p_page_index integer,
  p_status text, p_code text, p_retry_after_at timestamptz)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('auth_expired', 'paused_engine_unavailable', 'rate_limited', 'refused', 'failed')
     OR p_code IS NULL THEN
    RETURN QUERY SELECT 'reason_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.lease_owner IS DISTINCT FROM p_owner OR p_generation IS NULL OR r.lease_generation <> p_generation THEN
    RETURN QUERY SELECT 'lease_lost'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.lease_expires_at <= now() THEN
    RETURN QUERY SELECT 'lease_expired'::text, r.lease_generation, r.lease_expires_at, r.active_route; RETURN;
  END IF;
  IF r.status <> 'running' THEN
    RETURN QUERY SELECT 'run_not_running'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.pending_page_index IS NULL OR p_page_index IS NULL OR r.pending_page_index <> p_page_index THEN
    RETURN QUERY SELECT 'page_mismatch'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  BEGIN
    UPDATE public.salesnav_extraction_runs
       SET status = p_status, status_code = p_code, retry_after_at = p_retry_after_at,
           closed_at = CASE WHEN p_status IN ('auth_expired', 'paused_engine_unavailable') THEN NULL ELSE now() END,
           pending_page_index = NULL, pending_granted = NULL,
           lease_owner = NULL, lease_expires_at = NULL, lease_generation = r.lease_generation + 1,
           updated_at = now(), last_activity_at = now()
     WHERE id = r.id;
  EXCEPTION WHEN check_violation THEN
    -- a (status, code) pair 073's CHECK does not allow: nothing changes
    RETURN QUERY SELECT 'reason_invalid'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END;
  RETURN QUERY SELECT 'released_not_attempted'::text, r.lease_generation + 1, NULL::timestamptz, r.active_route;
END
$$;

-- 10. engine selection (Control Plane): record the chosen engine and why on an OPEN run nobody holds -------------
--     p_engine NULL = customer intervention required: the run stays 'queued' (nothing executes it).
--     p_engine set  = queued -> running (or a running, unheld, unreserved run moves engine), generation + 1.
CREATE OR REPLACE FUNCTION public.salesnav_run_select_engine(
  p_run_id uuid, p_organization_id uuid, p_engine text, p_reason text, p_detail text)
RETURNS TABLE (outcome text, generation bigint, expires_at timestamptz, engine text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r public.salesnav_extraction_runs%ROWTYPE;
BEGIN
  IF (p_engine IS NULL AND p_reason IS DISTINCT FROM 'customer_intervention_required')
     OR (p_engine = 'extension' AND p_reason IS DISTINCT FROM 'extension_eligible')
     OR (p_engine = 'rpa' AND p_reason IS DISTINCT FROM 'playwright_eligible')
     OR (p_engine IS NOT NULL AND p_engine NOT IN ('extension', 'rpa')) THEN
    RETURN QUERY SELECT 'reason_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF p_detail IS NOT NULL AND (p_detail !~ '^[a-z0-9_:,]+$' OR length(p_detail) > 300) THEN
    RETURN QUERY SELECT 'detail_invalid'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  SELECT * INTO r FROM public.salesnav_extraction_runs
   WHERE id = p_run_id AND organization_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'run_not_found'::text, NULL::bigint, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.active_route IS NULL THEN
    RETURN QUERY SELECT 'not_browser_run'::text, r.lease_generation, NULL::timestamptz, NULL::text; RETURN;
  END IF;
  IF r.status NOT IN ('queued', 'running') THEN
    RETURN QUERY SELECT 'run_not_open'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF r.lease_owner IS NOT NULL AND r.lease_expires_at > now() THEN
    RETURN QUERY SELECT 'lease_held'::text, r.lease_generation, r.lease_expires_at, r.active_route; RETURN;
  END IF;
  IF r.pending_page_index IS NOT NULL THEN
    RETURN QUERY SELECT 'reservation_outstanding'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
  END IF;
  IF p_engine IS NULL THEN
    IF r.status <> 'queued' THEN
      RETURN QUERY SELECT 'run_not_queued'::text, r.lease_generation, NULL::timestamptz, r.active_route; RETURN;
    END IF;
    UPDATE public.salesnav_extraction_runs
       SET engine_selection_reason = p_reason, engine_selection_detail = p_detail, engine_selected_at = now(),
           lease_owner = NULL, lease_expires_at = NULL,
           lease_generation = r.lease_generation + CASE WHEN r.lease_owner IS NULL THEN 0 ELSE 1 END,
           updated_at = now()
     WHERE id = r.id;
    RETURN QUERY SELECT 'recorded'::text, r.lease_generation + CASE WHEN r.lease_owner IS NULL THEN 0 ELSE 1 END,
      NULL::timestamptz, r.active_route;
    RETURN;
  END IF;
  UPDATE public.salesnav_extraction_runs
     SET status = 'running', status_code = NULL, active_route = p_engine, lease_owner = NULL, lease_expires_at = NULL,
         lease_generation = r.lease_generation + 1, engine_selection_reason = p_reason,
         engine_selection_detail = p_detail, engine_selected_at = now(), updated_at = now(),
         last_activity_at = CASE WHEN r.status = 'queued' THEN now() ELSE r.last_activity_at END
   WHERE id = r.id;
  RETURN QUERY SELECT 'selected'::text, r.lease_generation + 1, NULL::timestamptz, p_engine;
END
$$;

-- 11a. review 2 S4-8 + review 3 R3-6: the lease columns are writable ONLY through the functions below - for UPDATE
--      AND for INSERT (a run inserted with a lease owner / generation / uncertain page would bypass every function and
--      the BEFORE UPDATE fence trigger). A column privilege cannot narrow a TABLE-level grant (PostgreSQL ORs them), so
--      the table-level UPDATE and INSERT that 073 granted service_role are revoked and both are re-granted on every
--      OTHER column, enumerated from the catalog at apply time. A new run therefore takes the lease columns' defaults
--      (store.startSalesNavRun inserts none of them). SELECT is unchanged.
--      TRUE BEHAVIOUR FOR LATER MIGRATIONS: a migration that later ADDs a column to salesnav_extraction_runs gets NO
--      UPDATE or INSERT privilege on it for service_role (there is no table-level grant left to inherit). Unless that
--      migration also runs GRANT UPDATE (col), INSERT (col) ... TO service_role, every application write naming the
--      column fails at RUNTIME with 42501 (this file's postcondition ran once, at apply time, and does not re-run).
--      scripts/check-migration-quality.js flags such an ADD COLUMN without a matching GRANT (rule SNRUNS-GRANT).
--      Agent F (080 review B80-4, 2026-11-29): the re-granted set is EXPLICIT - 073's 33 columns plus this file's one
--      application-written column (page_submit_claimed_at) - not "every column the catalog holds now". A RE-RUN of this
--      file after a later migration (20270315000080: INSERT-only, immutable submission identity) must not widen that
--      migration's own column grants (proven on local PG17: the catalog-enumerated form granted UPDATE on
--      submission_key). Columns added by later migrations are theirs to grant.
DO $srl_column_grants$
DECLARE
  v_cols text;
  v_missing text;
  v_managed text[] := ARRAY['id', 'organization_id', 'transport', 'member_id', 'url_kind', 'canonical_url', 'status',
    'status_code', 'next_page_index', 'vendor_cursor', 'active_route', 'pending_page_index', 'pending_granted', 'list_total',
    'total_unreliable', 'last_has_next_page', 'pages_read', 'leads_read', 'accepted', 'rejected', 'created_count',
    'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused', 'seen_lead_keys', 'retry_after_at',
    'initiated_by', 'created_at', 'updated_at', 'last_activity_at', 'closed_at', 'page_submit_claimed_at'];
BEGIN
  SELECT string_agg(m, ', ') INTO v_missing FROM unnest(v_managed) m
   WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass
                      AND a.attname = m AND NOT a.attisdropped);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'SRL: managed column(s) missing from salesnav_extraction_runs: % - refusing to grant on an unknown shape', v_missing;
  END IF;
  -- A table-level REVOKE also revokes EVERY column-level grant of that privilege (PostgreSQL), so it would wipe a later
  -- migration's column grants on a re-run (proven on local PG17: 080's INSERT-only grants). Revoke only while the
  -- table-level privilege is still held (the first apply); a re-run finds it gone and only re-grants the managed set.
  IF has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE')
     OR has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'INSERT') THEN
    REVOKE UPDATE, INSERT ON TABLE public.salesnav_extraction_runs FROM service_role;
  END IF;
  SELECT string_agg(quote_ident(m), ', ') INTO v_cols FROM unnest(v_managed) m;
  EXECUTE format('GRANT UPDATE (%s), INSERT (%s) ON TABLE public.salesnav_extraction_runs TO service_role', v_cols, v_cols);
END
$srl_column_grants$;

-- 11. privileges: service_role only, for the seven callable functions -----------------------------------------------
REVOKE ALL ON FUNCTION public.salesnav_run_lease_claim(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_lease_renew(uuid, uuid, text, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_lease_release(uuid, uuid, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_lease_handoff(uuid, uuid, bigint, text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_lease_stop_not_attempted(uuid, uuid, text, bigint, integer, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salesnav_run_select_engine(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_claim(uuid, uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_renew(uuid, uuid, text, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_release(uuid, uuid, text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_handoff(uuid, uuid, bigint, text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_lease_stop_not_attempted(uuid, uuid, text, bigint, integer, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_run_select_engine(uuid, uuid, text, text, text) TO service_role;

COMMENT ON COLUMN public.salesnav_extraction_runs.lease_generation IS
  'Fencing generation: +1 on every change of holder (claim / handoff / release / uncertain close / reconcile / '
  'engine selection); never decreases (trigger salesnav_extraction_runs_lease_fence). Every reserve and page record '
  'names it; a stale holder matches no row.';
COMMENT ON COLUMN public.salesnav_extraction_runs.page_submit_claimed_at IS
  'Review 4 F-4: when the outstanding reservation''s /pages submission was claimed (single flight: a concurrent '
  'submission of the same reservation is answered PAGE_SUBMIT_IN_PROGRESS and ingests nothing). Cleared by the page '
  'record, a failed submission and every new reservation; a claim older than SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS '
  '(store.ts) is void (a crashed submitter).';
COMMENT ON COLUMN public.salesnav_extraction_runs.uncertain_page_index IS
  'The page whose reservation was outstanding when the lease lapsed, or when a lease-managed run was paused or '
  'closed with it outstanding (it may have been read). Set with unknown/response_lost, a pause (resume waits for '
  'reconciliation) or a close (final); cleared only by salesnav_run_lease_reconcile.';

-- 12. POSTCONDITIONS (each RAISEs, naming what tripped) ---------------------------------------------------------------
DO $verify$
DECLARE
  f text; v_def boolean; v_cfg text[]; v_n integer; r text; c text;
  v_callable text[] := ARRAY[
    'public.salesnav_run_lease_claim(uuid, uuid, text, text, integer)',
    'public.salesnav_run_lease_renew(uuid, uuid, text, bigint, integer)',
    'public.salesnav_run_lease_release(uuid, uuid, text, bigint)',
    'public.salesnav_run_lease_handoff(uuid, uuid, bigint, text, text, text, integer)',
    'public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint)',
    'public.salesnav_run_lease_stop_not_attempted(uuid, uuid, text, bigint, integer, text, text, timestamptz)',
    'public.salesnav_run_select_engine(uuid, uuid, text, text, text)'];
  v_internal text[] := ARRAY[
    'public.salesnav_run_lease_close_uncertain(uuid)',
    'public.salesnav_run_lease_fence_guard()'];
BEGIN
  FOREACH c IN ARRAY ARRAY['lease_owner', 'lease_generation', 'lease_expires_at', 'uncertain_page_index',
                           'engine_selection_reason', 'engine_selection_detail', 'engine_selected_at',
                           'reconciled_by', 'reconciled_at', 'reconcile_resolution', 'reconciled_page_index'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
                    AND attname = c AND NOT attisdropped) THEN
      RAISE EXCEPTION 'SRL postcondition: column salesnav_extraction_runs.% is missing', c;
    END IF;
  END LOOP;
  FOREACH c IN ARRAY ARRAY['salesnav_extraction_runs_lease_owner_shape', 'salesnav_extraction_runs_lease_pair',
                           'salesnav_extraction_runs_lease_owner_engine', 'salesnav_extraction_runs_lease_generation_nonneg',
                           'salesnav_extraction_runs_uncertain_page', 'salesnav_extraction_runs_engine_selection_reason',
                           'salesnav_extraction_runs_engine_selection_detail', 'salesnav_extraction_runs_engine_selection_pair',
                           'salesnav_extraction_runs_intervention_not_running',
                           'salesnav_extraction_runs_reconcile_resolution', 'salesnav_extraction_runs_reconcile_record',
                           -- 073's CHECKs (status_code / closed_at re-created by section 2b, the rest untouched)
                           'salesnav_extraction_runs_status_code', 'salesnav_extraction_runs_active_route',
                           'salesnav_extraction_runs_pending', 'salesnav_extraction_runs_closed_at'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass AND conname = c) THEN
      RAISE EXCEPTION 'SRL postcondition: constraint % is missing', c;
    END IF;
  END LOOP;
  -- Workstream D: the widened vocabulary is what is in force (CHECK, closed_at, the open-run index)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_status_code'
                  AND pg_get_constraintdef(oid) LIKE '%paused_engine_unavailable%lease_unconfirmed%engine_offline%') THEN
    RAISE EXCEPTION 'SRL postcondition: the status/code CHECK does not admit paused_engine_unavailable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_extraction_runs'::regclass
                  AND conname = 'salesnav_extraction_runs_closed_at'
                  AND pg_get_constraintdef(oid) LIKE '%paused_engine_unavailable%') THEN
    RAISE EXCEPTION 'SRL postcondition: the closed_at CHECK does not treat paused_engine_unavailable as open';
  END IF;
  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'salesnav_extraction_runs'
     AND indexname = 'salesnav_extraction_runs_one_open_per_member'
     AND indexdef LIKE 'CREATE UNIQUE INDEX%(member_id) WHERE%paused_engine_unavailable%';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SRL postcondition: the one-open-run index does not hold paused_engine_unavailable'; END IF;
  -- QA I-1 (owner rule D3): the reconcile reopen lands PAUSED; no reconcile branch writes status 'running'
  SELECT count(*) INTO v_n FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint)')
     AND p.prosrc ~ 'status = ''paused_engine_unavailable'', status_code = ''lease_unconfirmed'''
     AND p.prosrc !~ 'SET status = ''running''';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'SRL postcondition: salesnav_run_lease_reconcile must reopen paused_engine_unavailable / lease_unconfirmed and never set running';
  END IF;
  -- review 4 F-4: the single-flight submission claim exists and is an APPLICATION column (written by the store)
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.salesnav_extraction_runs'::regclass
                  AND attname = 'page_submit_claimed_at' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'SRL postcondition: column salesnav_extraction_runs.page_submit_claimed_at is missing';
  END IF;
  IF NOT has_column_privilege('service_role', 'public.salesnav_extraction_runs', 'page_submit_claimed_at', 'UPDATE') THEN
    RAISE EXCEPTION 'SRL postcondition: service_role cannot UPDATE page_submit_claimed_at';
  END IF;
  -- S4-8 / R3-6: service_role writes (UPDATE and INSERT) every column EXCEPT the lease set - both directions, column by
  -- column, and holds no table-level UPDATE or INSERT that would OR them back in
  IF has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE') THEN
    RAISE EXCEPTION 'SRL postcondition: service_role still holds TABLE-level UPDATE on salesnav_extraction_runs';
  END IF;
  IF has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'INSERT') THEN
    RAISE EXCEPTION 'SRL postcondition: service_role still holds TABLE-level INSERT on salesnav_extraction_runs';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'SELECT') THEN
    RAISE EXCEPTION 'SRL postcondition: service_role lost SELECT on salesnav_extraction_runs';
  END IF;
  FOR c IN SELECT a.attname FROM pg_attribute a
            WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF c IN ('lease_owner', 'lease_generation', 'lease_expires_at', 'uncertain_page_index', 'engine_selection_reason', 'engine_selection_detail', 'engine_selected_at', 'reconciled_by', 'reconciled_at', 'reconcile_resolution', 'reconciled_page_index') THEN
      IF has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'UPDATE') THEN
        RAISE EXCEPTION 'SRL postcondition: service_role can UPDATE lease column %', c;
      END IF;
      IF has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'INSERT') THEN
        RAISE EXCEPTION 'SRL postcondition: service_role can INSERT lease column %', c;
      END IF;
    ELSIF c IN ('id', 'organization_id', 'transport', 'member_id', 'url_kind', 'canonical_url', 'status',
                'status_code', 'next_page_index', 'vendor_cursor', 'active_route', 'pending_page_index', 'pending_granted',
                'list_total', 'total_unreliable', 'last_has_next_page', 'pages_read', 'leads_read', 'accepted', 'rejected',
                'created_count', 'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused',
                'seen_lead_keys', 'retry_after_at', 'initiated_by', 'created_at', 'updated_at', 'last_activity_at',
                'closed_at', 'page_submit_claimed_at')
      -- (B80-4: only the columns this file manages; a later migration's columns carry that migration's own grants)
      AND (NOT has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'UPDATE')
       OR NOT has_column_privilege('service_role', 'public.salesnav_extraction_runs', c, 'INSERT')) THEN
      RAISE EXCEPTION 'SRL postcondition: service_role cannot UPDATE / INSERT column % (a new column needs GRANT UPDATE (%), INSERT (%) TO service_role)', c, c, c;
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
         AND (has_column_privilege(r, 'public.salesnav_extraction_runs', c, 'UPDATE')
              OR has_column_privilege(r, 'public.salesnav_extraction_runs', c, 'INSERT')) THEN
        RAISE EXCEPTION 'SRL postcondition: % can UPDATE or INSERT column %', r, c;
      END IF;
    END LOOP;
  END LOOP;

  SELECT count(*) INTO v_n FROM pg_trigger
   WHERE tgrelid = 'public.salesnav_extraction_runs'::regclass AND tgname = 'salesnav_extraction_runs_lease_fence'
     AND NOT tgisinternal AND tgenabled = 'O';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SRL postcondition: the lease fence trigger is missing or disabled'; END IF;

  FOREACH f IN ARRAY v_callable LOOP
    SELECT p.prosecdef, p.proconfig INTO v_def, v_cfg FROM pg_proc p WHERE p.oid = to_regprocedure(f);
    IF NOT FOUND THEN RAISE EXCEPTION 'SRL postcondition: function % is missing', f; END IF;
    IF NOT v_def THEN RAISE EXCEPTION 'SRL postcondition: % must be SECURITY DEFINER', f; END IF;
    IF v_cfg IS DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN
      RAISE EXCEPTION 'SRL postcondition: % must pin search_path = public, pg_temp, found %', f, v_cfg;
    END IF;
    IF NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'SRL postcondition: service_role cannot EXECUTE %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'SRL postcondition: % can EXECUTE %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = to_regprocedure(f) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'SRL postcondition: PUBLIC holds EXECUTE on %', f;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY v_internal LOOP
    IF to_regprocedure(f) IS NULL THEN RAISE EXCEPTION 'SRL postcondition: function % is missing', f; END IF;
    SELECT p.prosecdef INTO v_def FROM pg_proc p WHERE p.oid = to_regprocedure(f);
    IF v_def THEN RAISE EXCEPTION 'SRL postcondition: internal % must NOT be SECURITY DEFINER', f; END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'SRL postcondition: % can EXECUTE internal %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = to_regprocedure(f) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'SRL postcondition: PUBLIC holds EXECUTE on internal %', f;
    END IF;
  END LOOP;

  RAISE NOTICE 'SRL: run lease + fencing on salesnav_extraction_runs verified - 11 lease columns + the submission claim, 11 CHECKs, fence trigger, lease columns neither updatable nor insertable by service_role, 7 service_role-only SECURITY DEFINER functions, 2 internal functions closed to every client role.';
END
$verify$;

COMMIT;
