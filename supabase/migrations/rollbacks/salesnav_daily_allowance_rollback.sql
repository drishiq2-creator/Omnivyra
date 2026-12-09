-- ROLLBACK for 20270316000050_salesnav_daily_allowance.sql
--
-- Drops the five functions (and with the tables, the five triggers), then the six tables. 074 (salesnav_daily_quota,
-- salesnav_consume_daily_quota) is NOT touched: the member counts written by salesnav_allowance_reserve stay.
--
-- ORDER: deploy code that no longer calls salesnav_allowance_reserve / salesnav_allowance_status FIRST. Code that still
-- calls them grants 0 once the functions are gone (fail-closed: every Sales Navigator read stops), never more.
-- LOSSY: the central policy, every company entitlement / suspension / revoke, every seat-evidence record, every allocation /
-- suspension, the configuration AUDIT HISTORY, the reservation ledger and today's company counts are erased. A
-- re-apply starts every account as 'unverified' (0). Run it with every Sales Navigator transport switched OFF.
--
-- GUARD: it REFUSES while it would discard anything that matters - any policy, company or account configuration row,
-- any audit row, any reservation for TODAY or YESTERDAY (UTC), or any company count for today or yesterday with
-- consumed > 0. Every table is LOCKED (ACCESS EXCLUSIVE, bounded by the lock_timeout below) BEFORE anything is
-- counted and before the acknowledgement short-circuit, so a reservation or configuration change that commits while
-- the guard runs is waited for and counted, never dropped with the tables.
--
-- To discard them knowingly, set the acknowledgement for the SESSION before running this file AS WRITTEN (the file
-- runs its own BEGIN, so a SET LOCAL issued before it does not reach the guard). Either:
--   in psql:   SET omnivyra.snda_rollback_ack = 'discard-sn-allowance';   then   \i <this file>
--   or:        PGOPTIONS='-c omnivyra.snda_rollback_ack=discard-sn-allowance' psql ... -f <this file>
-- The value must match EXACTLY (case- and space-sensitive). It is a session setting only; nothing is read from any
-- file or environment by the database. Never edit this file to bypass the guard.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE v_config bigint := 0; v_audit bigint := 0; v_recent_res bigint := 0; v_recent_use bigint := 0;
BEGIN
  -- lock first (held to COMMIT), so nothing can be reserved or configured between the count and the DROPs
  -- G-5: in the RESERVE's order (usage, then reservations, then the configuration it reads, then the audit), so a
  -- rollback and an in-flight reservation queue instead of deadlocking
  IF to_regclass('public.salesnav_allowance_policy') IS NOT NULL
     AND to_regclass('public.salesnav_company_allowance') IS NOT NULL
     AND to_regclass('public.salesnav_account_allowance') IS NOT NULL
     AND to_regclass('public.salesnav_account_eligibility') IS NOT NULL
     AND to_regclass('public.salesnav_company_allowance_usage') IS NOT NULL
     AND to_regclass('public.salesnav_allowance_reservations') IS NOT NULL
     AND to_regclass('public.salesnav_allowance_config_audit') IS NOT NULL THEN
    LOCK TABLE public.salesnav_company_allowance_usage, public.salesnav_allowance_reservations,
      public.salesnav_account_eligibility, public.salesnav_account_allowance, public.salesnav_company_allowance,
      public.salesnav_allowance_policy, public.salesnav_allowance_config_audit
      IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF coalesce(current_setting('omnivyra.snda_rollback_ack', true), '') = 'discard-sn-allowance' THEN
    RAISE NOTICE 'SNDA rollback: acknowledged (omnivyra.snda_rollback_ack) - allowance configuration, audit history, reservations and recent counts will be discarded';
    RETURN;
  END IF;
  IF to_regclass('public.salesnav_allowance_policy') IS NOT NULL THEN
    SELECT count(*) INTO v_config FROM public.salesnav_allowance_policy;
  END IF;
  IF to_regclass('public.salesnav_company_allowance') IS NOT NULL THEN
    v_config := v_config + (SELECT count(*) FROM public.salesnav_company_allowance);
  END IF;
  IF to_regclass('public.salesnav_account_allowance') IS NOT NULL THEN
    v_config := v_config + (SELECT count(*) FROM public.salesnav_account_allowance);
  END IF;
  IF to_regclass('public.salesnav_account_eligibility') IS NOT NULL THEN
    v_config := v_config + (SELECT count(*) FROM public.salesnav_account_eligibility);
  END IF;
  IF to_regclass('public.salesnav_allowance_config_audit') IS NOT NULL THEN
    SELECT count(*) INTO v_audit FROM public.salesnav_allowance_config_audit;
  END IF;
  IF to_regclass('public.salesnav_allowance_reservations') IS NOT NULL THEN
    SELECT count(*) INTO v_recent_res FROM public.salesnav_allowance_reservations r
     WHERE r.usage_day >= (now() AT TIME ZONE 'UTC')::date - 1;
  END IF;
  IF to_regclass('public.salesnav_company_allowance_usage') IS NOT NULL THEN
    SELECT count(*) INTO v_recent_use FROM public.salesnav_company_allowance_usage q
     WHERE q.consumed > 0 AND q.usage_day >= (now() AT TIME ZONE 'UTC')::date - 1;
  END IF;
  IF v_config > 0 OR v_audit > 0 OR v_recent_res > 0 OR v_recent_use > 0 THEN
    RAISE EXCEPTION 'SNDA rollback REFUSED: % configuration row(s), % audit row(s), % reservation(s) and % company count row(s) for today/yesterday (UTC) would be discarded. To proceed knowingly, set the session acknowledgement before running this file: SET omnivyra.snda_rollback_ack = ''discard-sn-allowance'' (or PGOPTIONS=''-c omnivyra.snda_rollback_ack=discard-sn-allowance'').', v_config, v_audit, v_recent_res, v_recent_use;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.salesnav_allowance_reconcile(uuid, date);
DROP FUNCTION IF EXISTS public.salesnav_allowance_status(uuid, text, date);
DROP FUNCTION IF EXISTS public.salesnav_allowance_reserve(uuid, text, date, integer, text, text);
DROP FUNCTION IF EXISTS public.salesnav_allowance_limits(uuid, text);
DROP TABLE IF EXISTS public.salesnav_allowance_reservations;
DROP TABLE IF EXISTS public.salesnav_company_allowance_usage;
DROP TABLE IF EXISTS public.salesnav_account_eligibility;
DROP TABLE IF EXISTS public.salesnav_account_allowance;
DROP TABLE IF EXISTS public.salesnav_company_allowance;
DROP TABLE IF EXISTS public.salesnav_allowance_policy;
DROP TABLE IF EXISTS public.salesnav_allowance_config_audit;
DROP FUNCTION IF EXISTS public.salesnav_allowance_config_audit_trg();
DROP FUNCTION IF EXISTS public.salesnav_allowance_stamp_trg();
DROP FUNCTION IF EXISTS public.salesnav_eligibility_stamp_trg();
DROP FUNCTION IF EXISTS public.salesnav_company_stamp_trg();

DO $verify$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['salesnav_allowance_policy', 'salesnav_company_allowance', 'salesnav_account_allowance', 'salesnav_account_eligibility',
                           'salesnav_company_allowance_usage', 'salesnav_allowance_reservations', 'salesnav_allowance_config_audit'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN RAISE EXCEPTION 'SNDA rollback postcondition: % still exists', t; END IF;
  END LOOP;
  IF to_regprocedure('public.salesnav_allowance_reserve(uuid, text, date, integer, text, text)') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_limits(uuid, text)') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_status(uuid, text, date)') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_reconcile(uuid, date)') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_config_audit_trg()') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_stamp_trg()') IS NOT NULL
     OR to_regprocedure('public.salesnav_eligibility_stamp_trg()') IS NOT NULL
     OR to_regprocedure('public.salesnav_company_stamp_trg()') IS NOT NULL THEN
    RAISE EXCEPTION 'SNDA rollback postcondition: a salesnav_allowance function still exists';
  END IF;
  IF to_regprocedure('public.salesnav_consume_daily_quota(uuid, text, date, integer, integer)') IS NULL
     OR to_regclass('public.salesnav_daily_quota') IS NULL THEN
    RAISE EXCEPTION 'SNDA rollback postcondition: 074 must be untouched';
  END IF;
END
$verify$;

COMMIT;
