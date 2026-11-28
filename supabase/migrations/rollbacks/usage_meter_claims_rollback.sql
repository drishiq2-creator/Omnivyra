-- Rollback for 20270315000040_usage_meter_claims.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added: the two functions and the claim register. usage_meter_monthly and
-- increment_usage_meter are untouched; every unit already CONSUMED stays in the meter (rolling back never
-- un-charges completed work). Reserved/held claims are lost with the table.
-- Run only with the code that calls usage_claim_reserve / usage_claim_settle rolled back: while that code is live,
-- a rolled-back register makes decideEntitlement answer 'unavailable' and new quota-controlled work is refused
-- (fail-closed by contract) - correct, but customer-visible.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP FUNCTION IF EXISTS public.usage_claim_settle(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.usage_claim_reserve(uuid, text, text, integer, numeric);
DROP TABLE IF EXISTS public.usage_meter_claims;
DO $verify$
BEGIN
  IF to_regclass('public.usage_meter_claims') IS NOT NULL THEN
    RAISE EXCEPTION 'UMC rollback: public.usage_meter_claims still present';
  END IF;
  IF to_regprocedure('public.usage_claim_reserve(uuid,text,text,integer,numeric)') IS NOT NULL
     OR to_regprocedure('public.usage_claim_settle(uuid,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'UMC rollback: a usage_claim_* function is still present';
  END IF;
  IF to_regprocedure('public.increment_usage_meter(uuid,integer,integer,bigint,bigint,bigint,bigint,bigint,numeric)') IS NULL THEN
    RAISE EXCEPTION 'UMC rollback: increment_usage_meter must be untouched';
  END IF;
END
$verify$;
COMMIT;
