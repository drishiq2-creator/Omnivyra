-- Rollback for 20270315000110_outreach_recipient_safeguard.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added: the commit function, the send ledger and the tenant policy table.
-- community_ai_actions and every other object are untouched.
--
-- REFUSES while the ledger holds a LIVE reservation younger than 30 days (decision 'allowed', not released): that row
-- is the only record that a message to that person was sent or may still be in flight; dropping it lets the next
-- equivalent message through. Run only after OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED is unset everywhere (the code then
-- never reads these objects) and, if the refusal fires, after an explicit owner decision (export the counts first;
-- the refusal reports the count only). The table is locked before the count, so nothing can be reserved in between.
-- A tenant policy row is configuration, not history: it is dropped with its table (re-applying the migration
-- restores the defaults, not the tenant values - export them first if they must survive).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE
  v_live bigint;
BEGIN
  IF to_regclass('public.outreach_recipient_sends') IS NULL THEN
    RETURN; -- already rolled back: nothing to guard
  END IF;
  EXECUTE 'LOCK TABLE public.outreach_recipient_sends IN ACCESS EXCLUSIVE MODE';
  EXECUTE $q$SELECT count(*) FROM public.outreach_recipient_sends
             WHERE decision = 'allowed' AND released_at IS NULL AND created_at > now() - interval '30 days'$q$ INTO v_live;
  IF v_live > 0 THEN
    RAISE EXCEPTION 'ORS rollback refused: % live reservation(s) younger than 30 days - owner decision required; nothing was dropped', v_live;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer);
DROP TABLE IF EXISTS public.outreach_recipient_sends;
DROP TABLE IF EXISTS public.outreach_recipient_policies;

DO $verify$
BEGIN
  IF to_regclass('public.outreach_recipient_sends') IS NOT NULL OR to_regclass('public.outreach_recipient_policies') IS NOT NULL THEN
    RAISE EXCEPTION 'ORS rollback postcondition: an outreach_recipient_* table is still present';
  END IF;
  IF to_regprocedure('public.outreach_recipient_send_commit(uuid,text,uuid,text[],text,text,text,text,uuid[],uuid[],integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'ORS rollback postcondition: outreach_recipient_send_commit is still present';
  END IF;
  IF to_regclass('public.community_ai_actions') IS NULL THEN
    RAISE EXCEPTION 'ORS rollback postcondition: community_ai_actions must be untouched';
  END IF;
END
$verify$;
COMMIT;
