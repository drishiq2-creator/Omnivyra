-- Rollback for 20270316000080_salesnav_account_invitations_and_usage_grants.sql (local; never applied).
-- Drops the redeem function and both tables. Fail-closed for the product: with no invitation table the /bind
-- invitation seam refuses (no invitation = no bind), and with no grant table no user other than the account owner may
-- run on an account.
-- WHAT IT DOES NOT UNDO: the 073 salesnav_member_owner / salesnav_member_bindings rows that successful redeems wrote stay
-- (they are ordinary 073 rows; unlink them through the normal unlink path if needed).
-- It DROPS EVERY INVITATION AND EVERY USAGE GRANT WITHOUT AN ACKNOWLEDGEMENT OR ROW-COUNT CHECK. Export the rows first
-- if the history is needed.
-- ORDER: deploy code that no longer calls the function / reads the tables FIRST.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('public.salesnav_account_invitations') IS NULL
     OR to_regclass('public.salesnav_account_usage_grants') IS NULL
     OR to_regprocedure('public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)') IS NULL THEN
    RAISE EXCEPTION 'SNIG rollback: 080 is not (fully) applied - nothing to roll back';
  END IF;
END $$;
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
                 WHERE n.nspname = 'public' AND p.proname = 'redeem_salesnav_account_invitation') THEN
    RAISE EXCEPTION 'SNIG rollback postcondition failed: an 080 object still exists';
  END IF;
END $$;
COMMIT;
