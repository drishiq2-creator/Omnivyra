-- ROLLBACK for 20270316000040_salesnav_company_daily_cap.sql
--
-- Drops the combined consume function, then the company count and the company setting. 074 (salesnav_daily_quota,
-- salesnav_consume_daily_quota) is NOT touched: the member counts written by the combined function stay.
--
-- ORDER: deploy code that no longer calls salesnav_consume_member_company_quota FIRST. Code that still calls it grants
-- 0 once the function is gone (fail-closed: every Sales Navigator read stops), never more.
-- LOSSY: today's company counts and every per-company setting are erased; a re-apply starts each company at the
-- default 300 with a fresh count for the day. Run it with every Sales Navigator transport switched OFF.
--
-- GUARD (G review M-1): it REFUSES while it would discard anything that matters - any per-company setting row, or any
-- company count for TODAY or YESTERDAY (UTC) with consumed > 0 (a mid-day rollback + re-apply would otherwise reset a
-- company set to 50 back to 300 with a fresh count). Both tables are LOCKED (ACCESS EXCLUSIVE, bounded by the
-- lock_timeout below) BEFORE anything is counted, so a consume that commits while the guard runs is waited for and
-- counted, never dropped with the tables (G delta1 N-1).
--
-- To discard them knowingly, set the acknowledgement for the SESSION before running this file AS WRITTEN (the file
-- runs its own BEGIN, so a SET LOCAL issued before it does not reach the guard). Either:
--   in psql:   SET omnivyra.sncc_rollback_ack = 'discard-company-caps';   then   \i <this file>
--   or:        PGOPTIONS='-c omnivyra.sncc_rollback_ack=discard-company-caps' psql ... -f <this file>
-- The value must match EXACTLY (case- and space-sensitive). It is a session setting only; nothing is read from any
-- file or environment by the database. Never edit this file to bypass the guard.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE v_settings bigint := 0; v_recent bigint := 0;
BEGIN
  -- N-1: lock first (held to COMMIT), so nothing can be consumed or configured between the count and the DROPs
  IF to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL
     AND to_regclass('public.salesnav_company_daily_quota') IS NOT NULL THEN
    LOCK TABLE public.salesnav_company_daily_cap_setting, public.salesnav_company_daily_quota IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF coalesce(current_setting('omnivyra.sncc_rollback_ack', true), '') = 'discard-company-caps' THEN
    RAISE NOTICE 'SNCC rollback: acknowledged (omnivyra.sncc_rollback_ack) - company settings and recent counts will be discarded';
    RETURN;
  END IF;
  IF to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL THEN
    SELECT count(*) INTO v_settings FROM public.salesnav_company_daily_cap_setting;
  END IF;
  IF to_regclass('public.salesnav_company_daily_quota') IS NOT NULL THEN
    SELECT count(*) INTO v_recent FROM public.salesnav_company_daily_quota q
     WHERE q.consumed > 0 AND q.usage_day >= (now() AT TIME ZONE 'UTC')::date - 1;
  END IF;
  IF v_settings > 0 OR v_recent > 0 THEN
    RAISE EXCEPTION 'SNCC rollback REFUSED: % company setting row(s) and % company count row(s) for today/yesterday (UTC) with consumed > 0 would be discarded. To proceed knowingly, set the session acknowledgement before running this file: SET omnivyra.sncc_rollback_ack = ''discard-company-caps'' (or PGOPTIONS=''-c omnivyra.sncc_rollback_ack=discard-company-caps'').', v_settings, v_recent;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer);
DROP TABLE IF EXISTS public.salesnav_company_daily_quota;
DROP TABLE IF EXISTS public.salesnav_company_daily_cap_setting;

DO $verify$
BEGIN
  IF to_regprocedure('public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'SNCC rollback postcondition: salesnav_consume_member_company_quota still exists';
  END IF;
  IF to_regclass('public.salesnav_company_daily_quota') IS NOT NULL THEN
    RAISE EXCEPTION 'SNCC rollback postcondition: salesnav_company_daily_quota still exists';
  END IF;
  IF to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL THEN
    RAISE EXCEPTION 'SNCC rollback postcondition: salesnav_company_daily_cap_setting still exists';
  END IF;
END
$verify$;

COMMIT;
