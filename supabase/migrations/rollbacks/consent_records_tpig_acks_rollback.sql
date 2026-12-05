-- ROLLBACK for 20270312000001_consent_records_tpig_acks.sql
--
-- VALID ONLY BEFORE THE FIRST TPIG ROW. consent_records is append-only (DELETE blocked by trigger), so a
-- 'tpig_general_agreement' / 'tpig_provider_agreement' row can never be removed, and narrowing the check would fail on
-- it. This file therefore REFUSES, with the count, when any such row exists - it never fails mid-way.
-- Restores the exact 9-value check of 20270217000075, validated.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- SN agreement gap A-2 / G 1-3 (2026-12-05): no TPIG row may land between the count and the narrowing, and the lock is
-- the FINAL one (the ALTER below needs ACCESS EXCLUSIVE). Taking a weaker lock first and upgrading it deadlocked
-- against an app transaction that reads then writes consent_records (G7). Readers and writers wait until COMMIT:
-- run in a quiet window; on 'lock timeout' (55P03) nothing changed - re-run.
LOCK TABLE public.consent_records IN ACCESS EXCLUSIVE MODE;

DO $pre$
DECLARE v_n bigint;
BEGIN
  SELECT count(*) INTO v_n FROM public.consent_records
   WHERE capability IN ('tpig_general_agreement', 'tpig_provider_agreement');
  IF v_n > 0 THEN
    RAISE EXCEPTION 'tpig acks rollback REFUSED: % TPIG acceptance row(s) exist in the append-only ledger; the 11-value check must stay', v_n;
  END IF;
END
$pre$;

ALTER TABLE public.consent_records DROP CONSTRAINT IF EXISTS consent_records_capability_check;
ALTER TABLE public.consent_records ADD CONSTRAINT consent_records_capability_check
  CHECK (capability IN (
    'publish', 'listen', 'monitor_competitors',
    'ingest_dms', 'ingest_comments', 'ingest_mentions', 'ingest_communities',
    'tenant_data_controller_ack',
    'salesnav_linkedin_restriction_ack'
  )) NOT VALID;
ALTER TABLE public.consent_records VALIDATE CONSTRAINT consent_records_capability_check;

DO $verify$
DECLARE v text[];
BEGIN
  SELECT array_agg(m[1] ORDER BY m[1]) INTO v
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_capability_check' AND c.convalidated;
  IF v IS DISTINCT FROM ARRAY['ingest_comments','ingest_communities','ingest_dms','ingest_mentions','listen',
                              'monitor_competitors','publish','salesnav_linkedin_restriction_ack',
                              'tenant_data_controller_ack']::text[] THEN
    RAISE EXCEPTION 'tpig acks rollback postcondition: check is %, expected the 9 values, validated', v;
  END IF;
END
$verify$;

COMMIT;
