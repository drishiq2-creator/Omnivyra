-- ROLLBACK for 20270312000002_tpig_agreement_documents_and_requests.sql
-- VALID ONLY while both tables are EMPTY: documents are acceptance evidence and are never deleted. REFUSES otherwise.
-- The bucket is left in place (empty-bucket removal is a storage operation, not part of this rollback).

BEGIN;

DO $pre$
DECLARE v_d bigint; v_r bigint;
BEGIN
  SELECT count(*) INTO v_d FROM public.integration_agreement_documents;
  SELECT count(*) INTO v_r FROM public.integration_agreement_requests;
  IF v_d > 0 OR v_r > 0 THEN
    RAISE EXCEPTION 'tpig documents rollback REFUSED: % document(s) and % request(s) exist', v_d, v_r;
  END IF;
END
$pre$;

DO $pol$
BEGIN
  -- Symmetric with the conditional policy step of 0312-2: drop ONLY if it exists (DROP POLICY IF EXISTS on a table the
  -- role does not own fails even when there is no such policy - the Production case).
  IF to_regclass('storage.objects') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('storage.objects') AND polname = 'tpig_agreements_deny_client_all') THEN
    EXECUTE 'DROP POLICY IF EXISTS tpig_agreements_deny_client_all ON storage.objects';
  END IF;
END
$pol$;

DROP FUNCTION IF EXISTS public.tpig_record_acceptance(jsonb);
DROP FUNCTION IF EXISTS public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text);
DROP TABLE public.integration_agreement_requests;
DROP TRIGGER IF EXISTS integration_agreement_documents_append_only ON public.integration_agreement_documents;
DROP TABLE public.integration_agreement_documents;
DROP FUNCTION IF EXISTS public.integration_agreement_documents_append_only();
DROP FUNCTION IF EXISTS public.integration_agreement_documents_no_truncate();

COMMIT;
