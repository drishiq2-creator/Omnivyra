-- ROLLBACK for 20270312000002_tpig_agreement_documents_and_requests.sql
-- VALID ONLY while both tables are EMPTY: documents are acceptance evidence and are never deleted. REFUSES otherwise.
-- The bucket is left in place (empty-bucket removal is a storage operation, not part of this rollback).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- SN agreement gap A-2 (2026-12-05): lock BOTH evidence tables BEFORE counting them. Without this, an acceptance in
-- flight during the rollback (invisible to the count) commits while DROP TABLE waits and is dropped with the table,
-- orphaning its consent row (reproduced on local PG17: round33/tpig-0312-package verification T11).
-- G 1-3: EVERY lock the DROPs below need, taken FIRST and in the APP's order (an acceptance writes consent_records,
-- checks its companies FK, then writes the document); DROP TABLE of the FKs and DROP POLICY need ACCESS EXCLUSIVE on
-- consent_records, companies and storage.objects - taking them later would be a lock upgrade that deadlocks against
-- an acceptance in flight. Quiet window: app reads of these tables and Storage wait until COMMIT (lock_timeout 5s).
LOCK TABLE public.consent_records IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.companies IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.integration_agreement_documents IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.integration_agreement_requests IN ACCESS EXCLUSIVE MODE;
DO $st$ BEGIN IF to_regclass('storage.objects') IS NOT NULL THEN EXECUTE 'LOCK TABLE storage.objects IN ACCESS EXCLUSIVE MODE'; END IF; END $st$;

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
  IF to_regclass('storage.objects') IS NOT NULL THEN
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
