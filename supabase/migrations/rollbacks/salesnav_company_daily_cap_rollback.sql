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
-- company set to 50 back to 300 with a fresh count). To discard them knowingly, in the SAME transaction:
--   SET LOCAL omnivyra.sncc_rollback_ack = 'discard-company-caps';
-- (a session setting only; nothing is read from any file or environment).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE v_settings bigint := 0; v_recent bigint := 0;
BEGIN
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
    RAISE EXCEPTION 'SNCC rollback REFUSED: % company setting row(s) and % company count row(s) for today/yesterday (UTC) with consumed > 0 would be discarded. To proceed knowingly: SET LOCAL omnivyra.sncc_rollback_ack = ''discard-company-caps'' in the same transaction.', v_settings, v_recent;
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
