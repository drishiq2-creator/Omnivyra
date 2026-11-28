-- Rollback for 20270315000040_usage_meter_claims.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added: the two functions and the claim register. usage_meter_monthly and
-- increment_usage_meter are untouched; every unit already CONSUMED stays in the meter (rolling back never
-- un-charges completed work).
--
-- REFUSES while any claim is OPEN (reserved or held) - review F40-1. A held claim is outcome-unknown work that may
-- have been delivered and is not metered; a reserved claim is work that may still be sent. Dropping either loses the
-- charge and the only record that one is owed. The operator settles them first (consume / release / resolve the
-- unknown outcome); then the rollback drops only consumed / released HISTORY (the meter keeps the consumed units).
-- The refusal reports the count only. The table is locked before the count, so no claim can be opened in between.
--
-- Run only with the code that calls usage_claim_reserve / usage_claim_settle rolled back: while that code is live,
-- a rolled-back register makes decideEntitlement answer 'unavailable' and new quota-controlled work is not started
-- (fail-closed by contract) - correct, but customer-visible.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE
  v_open bigint;
BEGIN
  IF to_regclass('public.usage_meter_claims') IS NULL THEN
    RETURN; -- already rolled back: nothing to guard
  END IF;
  EXECUTE 'LOCK TABLE public.usage_meter_claims IN ACCESS EXCLUSIVE MODE';
  EXECUTE $q$SELECT count(*) FROM public.usage_meter_claims WHERE state IN ('reserved', 'held')$q$ INTO v_open;
  IF v_open > 0 THEN
    RAISE EXCEPTION 'UMC rollback refused: % open claim(s) (reserved/held) - settle them first; nothing was dropped', v_open;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.usage_claim_settle(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.usage_claim_reserve(uuid, text, text, integer, numeric);
DROP TABLE IF EXISTS public.usage_meter_claims;

DO $verify$
BEGIN
  IF to_regclass('public.usage_meter_claims') IS NOT NULL THEN
    RAISE EXCEPTION 'UMC rollback postcondition: public.usage_meter_claims still present';
  END IF;
  IF to_regprocedure('public.usage_claim_reserve(uuid,text,text,integer,numeric)') IS NOT NULL
     OR to_regprocedure('public.usage_claim_settle(uuid,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'UMC rollback postcondition: a usage_claim_* function is still present';
  END IF;
  IF to_regprocedure('public.increment_usage_meter(uuid,integer,integer,bigint,bigint,bigint,bigint,bigint,numeric)') IS NULL THEN
    RAISE EXCEPTION 'UMC rollback postcondition: increment_usage_meter must be untouched';
  END IF;
  IF to_regclass('public.usage_meter_monthly') IS NULL THEN
    RAISE EXCEPTION 'UMC rollback postcondition: usage_meter_monthly (the meter, with every consumed unit) must be untouched';
  END IF;
END
$verify$;
COMMIT;
