-- Rollback for 20270315000110_outreach_recipient_safeguard.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added: the commit function, the send ledger and the tenant policy table.
-- community_ai_actions and every other object are untouched.
--
-- REFUSES while the ledger holds a LIVE reservation (decision 'allowed', not released) younger than the LONGEST window
-- any tenant can configure - 90 days, or the largest window in an actual policy row if that is larger (review F110-2;
-- the policy CHECKs cap every window at 90 days, the max() is defence in depth): that row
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
  v_live   bigint;
  v_window bigint := 7776000; -- 90 days: the largest window the policy CHECKs admit
  v_policy bigint;
BEGIN
  IF to_regclass('public.outreach_recipient_sends') IS NULL THEN
    RETURN; -- already rolled back: nothing to guard
  END IF;
  EXECUTE 'LOCK TABLE public.outreach_recipient_sends IN ACCESS EXCLUSIVE MODE';
  IF to_regclass('public.outreach_recipient_policies') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.outreach_recipient_policies IN ACCESS EXCLUSIVE MODE';
    EXECUTE $q$SELECT max(greatest(duplicate_window_seconds, frequency_window_seconds, min_gap_seconds, uncertain_hold_seconds))
               FROM public.outreach_recipient_policies$q$ INTO v_policy;
    v_window := greatest(v_window, coalesce(v_policy, 0));
  END IF;
  EXECUTE $q$SELECT count(*) FROM public.outreach_recipient_sends
             WHERE decision = 'allowed' AND released_at IS NULL AND created_at > now() - make_interval(secs => $1)$q$
    INTO v_live USING v_window;
  IF v_live > 0 THEN
    RAISE EXCEPTION 'ORS rollback refused: % live reservation(s) younger than the longest configurable window (% s) - owner decision required; nothing was dropped', v_live, v_window;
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
