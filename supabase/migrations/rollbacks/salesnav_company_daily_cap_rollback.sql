-- ROLLBACK for 20270316000040_salesnav_company_daily_cap.sql
--
-- Drops the combined consume function, then the company count and the company setting. 074 (salesnav_daily_quota,
-- salesnav_consume_daily_quota) is NOT touched: the member counts written by the combined function stay.
--
-- ORDER: deploy code that no longer calls salesnav_consume_member_company_quota FIRST. Code that still calls it grants
-- 0 once the function is gone (fail-closed: every Sales Navigator read stops), never more.
-- LOSSY: today's company counts and every per-company setting are erased; a re-apply starts each company at the
-- default 300 with a fresh count for the day. Run it with every Sales Navigator transport switched OFF.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
