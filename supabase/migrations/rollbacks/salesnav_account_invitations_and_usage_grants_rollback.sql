-- ROLLBACK for 20270316000080_salesnav_account_invitations_and_usage_grants.sql (local; never applied).
--
-- Drops the seven functions (redeem_salesnav_account_invitation, create_salesnav_account_invitation,
-- revoke_salesnav_account_invitation, salesnav_usage_grant_usable, create_salesnav_usage_grant,
-- consent_salesnav_usage_grant, revoke_salesnav_usage_grants) and both tables. Fail-closed for the product: with no
-- invitation table the /bind invitation seam refuses (no invitation = no bind), and with no grant table / usable()
-- no user other than the account owner may run on an account.
-- WHAT IT DOES NOT UNDO: the 073 salesnav_member_owner / salesnav_member_bindings rows that successful redeems wrote stay
-- (they are ordinary 073 rows; unlink them through the normal unlink path if needed).
-- ORDER: deploy code that no longer calls the functions / reads the tables FIRST.
--
-- GUARD (the 050 / 060 pattern): both tables are LOCKED (ACCESS EXCLUSIVE, bounded by the lock_timeout below) BEFORE
-- anything is counted and before the acknowledgement short-circuit, so an invitation or grant that commits while the
-- guard runs is waited for and counted, never dropped with the tables. It then REFUSES while either table holds ANY
-- row (invitation history, grant history: every row is history, nothing is derived). Export the rows first if the
-- history is needed.
--
-- HOW TO SET THE ACKNOWLEDGEMENT. Run this file AS WRITTEN, from a session that is NOT inside a transaction, after
-- setting the acknowledgement at SESSION level by exactly one of:
--   (a) in psql, a plain SET (not SET LOCAL), then the file in the SAME session:
--         SET omnivyra.snig_rollback_ack = 'discard-sn-invitations-grants';
--         \i <this file>
--   (b) PGOPTIONS, which sets it for the whole session at connect time:
--         PGOPTIONS='-c omnivyra.snig_rollback_ack=discard-sn-invitations-grants' psql ... -f <this file>
-- Do NOT use SET LOCAL. Outside a transaction, SET LOCAL has no effect (PostgreSQL only warns "can only be used in
-- transaction blocks"), so the guard does not see it and REFUSES. Inside a transaction you opened yourself, the file's
-- BEGIN only warns ("there is already a transaction in progress"), so the guard WOULD see it, but the file's COMMIT
-- would then end your transaction: that is not a supported way to run this file.
-- The value must match EXACTLY (case- and space-sensitive). Nothing is read from any file or environment by the
-- database. Never edit this file to bypass the guard.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $guard$
DECLARE v_inv bigint := 0; v_grants bigint := 0;
BEGIN
  IF to_regclass('public.salesnav_account_invitations') IS NULL
     OR to_regclass('public.salesnav_account_usage_grants') IS NULL
     OR to_regprocedure('public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)') IS NULL
     OR to_regprocedure('public.create_salesnav_account_invitation(uuid, uuid, uuid, text, timestamptz)') IS NULL
     OR to_regprocedure('public.revoke_salesnav_account_invitation(uuid, uuid, uuid, text)') IS NULL
     OR to_regprocedure('public.salesnav_usage_grant_usable(uuid, text, uuid)') IS NULL
     OR to_regprocedure('public.create_salesnav_usage_grant(uuid, text, uuid, uuid)') IS NULL
     OR to_regprocedure('public.consent_salesnav_usage_grant(uuid, uuid, uuid)') IS NULL
     OR to_regprocedure('public.revoke_salesnav_usage_grants(uuid, text, uuid, uuid, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'SNIG rollback: 080 is not (fully) applied - nothing to roll back';
  END IF;
  -- lock first (held to COMMIT), so nothing can be invited / granted between the count and the DROPs
  LOCK TABLE public.salesnav_account_invitations, public.salesnav_account_usage_grants IN ACCESS EXCLUSIVE MODE;
  IF coalesce(current_setting('omnivyra.snig_rollback_ack', true), '') = 'discard-sn-invitations-grants' THEN
    RAISE NOTICE 'SNIG rollback: acknowledged (omnivyra.snig_rollback_ack) - every invitation and usage grant row is discarded';
    RETURN;
  END IF;
  SELECT count(*) INTO v_inv FROM public.salesnav_account_invitations;
  SELECT count(*) INTO v_grants FROM public.salesnav_account_usage_grants;
  IF v_inv > 0 OR v_grants > 0 THEN
    RAISE EXCEPTION 'SNIG rollback REFUSED: % invitation row(s) and % usage grant row(s) would be discarded. To proceed knowingly, set the session acknowledgement (plain SET, not SET LOCAL) before running this file: SET omnivyra.snig_rollback_ack = ''discard-sn-invitations-grants'' (or PGOPTIONS=''-c omnivyra.snig_rollback_ack=discard-sn-invitations-grants'').', v_inv, v_grants;
  END IF;
END
$guard$;
DROP FUNCTION public.revoke_salesnav_account_invitation(uuid, uuid, uuid, text);
DROP FUNCTION public.create_salesnav_account_invitation(uuid, uuid, uuid, text, timestamptz);
DROP FUNCTION public.revoke_salesnav_usage_grants(uuid, text, uuid, uuid, uuid, text);
DROP FUNCTION public.consent_salesnav_usage_grant(uuid, uuid, uuid);
DROP FUNCTION public.create_salesnav_usage_grant(uuid, text, uuid, uuid);
DROP FUNCTION public.salesnav_usage_grant_usable(uuid, text, uuid);
DROP FUNCTION public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text);
DROP TABLE public.salesnav_account_usage_grants;
DROP TABLE public.salesnav_account_invitations;
DO $$
BEGIN
  IF to_regclass('public.salesnav_account_invitations') IS NOT NULL
     OR to_regclass('public.salesnav_account_usage_grants') IS NOT NULL
     OR to_regclass('public.snai_one_open_per_invitee') IS NOT NULL
     OR to_regclass('public.snag_one_active_per_grantee') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = 'public'
                   AND p.proname IN ('redeem_salesnav_account_invitation', 'create_salesnav_account_invitation',
                                     'revoke_salesnav_account_invitation', 'salesnav_usage_grant_usable',
                                     'create_salesnav_usage_grant', 'consent_salesnav_usage_grant',
                                     'revoke_salesnav_usage_grants')) THEN
    RAISE EXCEPTION 'SNIG rollback postcondition failed: an 080 object still exists';
  END IF;
END $$;
COMMIT;
