-- 20270312000001 consent_records_tpig_acks
--
-- TPIG Phase B (owner directive, 2026-11-27): Third-Party Integration Governance acceptances are recorded in the
-- EXISTING append-only consent ledger (consent_records: only revoked_at/revoked_by may change after insert, DELETE
-- blocked), following the tenant-data-controller (20270209000002) and Sales Navigator (20270217000075) precedents.
-- No competing acceptance ledger. One row per acceptance, in existing columns only (no new column):
--   capability      'tpig_general_agreement'   the general TPIG acknowledgement + the per-platform declarations
--                   'tpig_provider_agreement'  a provider-specific integration agreement
--   platform        'tpig' (general) | 'tpig:<category>:<provider>' (provider) - served by the existing
--                   (organization_id, platform, capability, granted_at DESC) index
--   consent_version the agreement version; scope_snapshot = the accepted scopes / functionality keys
--   metadata        { text_sha256, agreement_id, agreement_status, legal_company_name, authority_declaration,
--                     accepted_by_name, accepted_by_role, accepted_timezone, idempotency_key, declarations?, ... }
-- Writer/reader: backend/services/tpig/integrationAgreementLedger.ts. Readers fail CLOSED on an unreadable ledger.
--
-- WHAT THIS DOES: replaces consent_records_capability_check with the SAME name and exactly two more values.
-- PRE-IMAGE: the 9 values of 20270217000075. Any other value set, or an unvalidated check, REFUSES (drift: stop and
-- reconcile - never "just add a value"). The append-only triggers are pre-imaged and must be unchanged afterwards.
--
-- LOCKING: as 075 - the new CHECK is a strict superset of the validated 9-value check, added NOT VALID and validated
-- in this transaction (consent_records is a low-volume ledger).
--
-- ROLLBACK (rollbacks/consent_records_tpig_acks_rollback.sql) is valid ONLY before the first TPIG row: the ledger is
-- append-only, so such a row can never be deleted, and narrowing would fail on it. The rollback REFUSES with the count.
--
-- APPLIED STATUS: this version has never been applied anywhere. LOCAL / disposable databases only (owner: no
-- Production database change in TPIG Phase B).

BEGIN;
-- K3 (Agent F, 2026-11-29): bound every lock wait and every statement, so an apply never queues behind live
-- traffic for long (ACCESS EXCLUSIVE waiters block every later reader). SET LOCAL ends with this transaction,
-- so re-running the file is unaffected (idempotence unchanged).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE TEMP TABLE _tpig_trigger_preimage ON COMMIT DROP AS
  SELECT t.tgname::text AS tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype,
         p.oid::regprocedure::text AS fn, md5(replace(p.prosrc, E'\r', '')) AS body_md5
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = to_regclass('public.consent_records')
     AND t.tgname IN ('consent_records_append_only', 'consent_records_no_delete');

DO $pre$
DECLARE
  v text[]; v_valid boolean; v_n integer;
BEGIN
  IF to_regclass('public.consent_records') IS NULL THEN
    RAISE EXCEPTION 'tpig acks precondition: public.consent_records does not exist';
  END IF;
  SELECT array_agg(m[1] ORDER BY m[1]), bool_and(c.convalidated) INTO v, v_valid
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.consent_records'::regclass
     AND c.conname = 'consent_records_capability_check';
  -- Agent F (2026-11-29, idempotence proof R6): a RE-RUN finds this file's own 11-value post-image; that is not
  -- drift - the DROP/ADD below re-creates the same CHECK (a no-op in effect). Anything else still refuses.
  IF v IS DISTINCT FROM ARRAY['ingest_comments','ingest_communities','ingest_dms','ingest_mentions','listen',
                              'monitor_competitors','publish','salesnav_linkedin_restriction_ack',
                              'tenant_data_controller_ack']::text[]
     AND v IS DISTINCT FROM ARRAY['ingest_comments','ingest_communities','ingest_dms','ingest_mentions','listen',
                              'monitor_competitors','publish','salesnav_linkedin_restriction_ack',
                              'tenant_data_controller_ack','tpig_general_agreement','tpig_provider_agreement']::text[] THEN
    RAISE EXCEPTION 'tpig acks precondition: consent_records_capability_check is %, expected EXACTLY the 9 values of 20270217000075 (or this file''s own 11-value post-image on a re-run) (drift: stop and reconcile)', v;
  END IF;
  IF v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'tpig acks precondition: consent_records_capability_check is NOT VALIDATED - stop';
  END IF;
  SELECT count(*) INTO v_n FROM _tpig_trigger_preimage;
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'tpig acks precondition: expected both append-only triggers on consent_records, found %', v_n;
  END IF;
END
$pre$;

ALTER TABLE public.consent_records DROP CONSTRAINT IF EXISTS consent_records_capability_check;
ALTER TABLE public.consent_records ADD CONSTRAINT consent_records_capability_check
  CHECK (capability IN (
    'publish', 'listen', 'monitor_competitors',
    'ingest_dms', 'ingest_comments', 'ingest_mentions', 'ingest_communities',
    'tenant_data_controller_ack',
    'salesnav_linkedin_restriction_ack',
    'tpig_general_agreement', 'tpig_provider_agreement'
  )) NOT VALID;
ALTER TABLE public.consent_records VALIDATE CONSTRAINT consent_records_capability_check;

DO $post$
DECLARE
  v text[]; v_valid boolean; v_drift text;
BEGIN
  SELECT array_agg(m[1] ORDER BY m[1]), bool_and(c.convalidated) INTO v, v_valid
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.consent_records'::regclass
     AND c.conname = 'consent_records_capability_check';
  IF v IS DISTINCT FROM ARRAY['ingest_comments','ingest_communities','ingest_dms','ingest_mentions','listen',
                              'monitor_competitors','publish','salesnav_linkedin_restriction_ack',
                              'tenant_data_controller_ack','tpig_general_agreement','tpig_provider_agreement']::text[] THEN
    RAISE EXCEPTION 'tpig acks postcondition: consent_records_capability_check is %, expected EXACTLY the 11 values', v;
  END IF;
  IF v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'tpig acks postcondition: consent_records_capability_check is not validated';
  END IF;

  SELECT string_agg(coalesce(a.tgname, b.tgname), ', ') INTO v_drift
    FROM _tpig_trigger_preimage a
    FULL JOIN (
      SELECT t.tgname::text AS tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype,
             p.oid::regprocedure::text AS fn, md5(replace(p.prosrc, E'\r', '')) AS body_md5
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgrelid = 'public.consent_records'::regclass
         AND t.tgname IN ('consent_records_append_only', 'consent_records_no_delete')
    ) b ON a.tgname = b.tgname
   WHERE a.tgname IS NULL OR b.tgname IS NULL OR a.tgenabled <> b.tgenabled OR a.tgtype <> b.tgtype
      OR a.fn <> b.fn OR a.body_md5 <> b.body_md5;
  IF v_drift IS NOT NULL THEN
    RAISE EXCEPTION 'tpig acks postcondition: append-only trigger(s) changed during this migration: %', v_drift;
  END IF;
  IF EXISTS (SELECT 1 FROM _tpig_trigger_preimage WHERE tgenabled NOT IN ('O', 'A')) THEN
    RAISE EXCEPTION 'tpig acks postcondition: an append-only trigger is not enabled for ordinary writes';
  END IF;

  RAISE NOTICE 'tpig acks: consent_records_capability_check is exactly 11 values, validated; both append-only triggers unchanged.';
END
$post$;

COMMIT;
