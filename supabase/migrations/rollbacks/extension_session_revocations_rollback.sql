-- Rollback for 20270316000030_extension_session_revocations.sql (local; never applied).
-- REFUSES while any revocation row exists: dropping it would silently RE-ENABLE revoked sessions. Lock, then count.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
DECLARE v_n bigint;
BEGIN
  IF to_regclass('public.extension_session_revocations') IS NULL THEN
    RAISE EXCEPTION 'ESR rollback: table absent - nothing to roll back';
  END IF;
  LOCK TABLE public.extension_session_revocations IN ACCESS EXCLUSIVE MODE;
  SELECT count(*) INTO v_n FROM public.extension_session_revocations;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'ESR rollback: % revocation row(s) exist - dropping them would re-enable revoked sessions', v_n;
  END IF;
END $$;
DROP FUNCTION public.revoke_extension_sessions(uuid, uuid, text, uuid, text);
DROP TABLE public.extension_session_revocations;
DO $$
BEGIN
  IF to_regclass('public.extension_session_revocations') IS NOT NULL
     OR to_regprocedure('public.revoke_extension_sessions(uuid, uuid, text, uuid, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'ESR rollback postcondition failed';
  END IF;
END $$;
COMMIT;
