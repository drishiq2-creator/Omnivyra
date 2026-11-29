-- 20270312000003 email_jobs_tpig_agreement_notice
--
-- TPIG Phase B, Workstream E (owner directive, 2026-11-27). The Company Admin notices for third-party integration
-- agreements (accepted / withdrawn / superseded) reuse the EXISTING outbox: email_jobs + the /api/cron/email-jobs
-- drain + the send-transactional-email Edge Function. No new notification table, queue or worker.
--
-- WHAT THIS DOES: replaces email_jobs_job_type_check with the SAME name and exactly ONE more value,
-- 'tpig_agreement_notice'. Nothing else changes: no column, no index, no function, no status value. A notice whose
-- recipient is blocked by the TPIG test-recipient allowlist is recorded with the EXISTING status 'dead' and
-- last_error 'SKIPPED:<reason>' (visible, never claimed - claim_email_jobs only takes pending/failed).
--
-- PRE-IMAGE: the 7 values of 20260639_email_jobs_async_invite_pipeline.sql, validated. Any other value set, or an
-- unvalidated check, REFUSES (drift: stop and reconcile - never "just add a value").
-- POSTCONDITION: exactly the 8 values, validated.
--
-- LOCKING: the new CHECK is a strict superset of the validated 7-value check; it is added NOT VALID and validated in
-- this transaction. lock_timeout bounds the ACCESS EXCLUSIVE wait so a busy drain cannot be queued behind for long.
--
-- ROLLBACK: rollbacks/email_jobs_tpig_agreement_notice_rollback.sql - valid ONLY while no 'tpig_agreement_notice'
-- row exists (it refuses with the count otherwise; email_jobs rows are delivery evidence).
-- APPLIED STATUS: never applied anywhere. LOCAL / disposable databases only (owner: no Production database change in
-- TPIG Phase B).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $pre$
DECLARE
  v text[]; v_valid boolean;
BEGIN
  IF to_regclass('public.email_jobs') IS NULL THEN
    RAISE EXCEPTION 'tpig notice precondition: public.email_jobs does not exist';
  END IF;
  SELECT array_agg(m[1] ORDER BY m[1]), bool_and(c.convalidated) INTO v, v_valid
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.email_jobs'::regclass
     AND c.conname = 'email_jobs_job_type_check';
  -- Agent F (2026-11-29, idempotence proof R6): a RE-RUN finds this file's own 8-value post-image; not drift.
  IF v IS DISTINCT FROM ARRAY['company_referral','inbound_signup_notice','invite','magic_link','reset',
                              'team_invite_credentials','team_invite_magic_link']::text[]
     AND v IS DISTINCT FROM ARRAY['company_referral','inbound_signup_notice','invite','magic_link','reset',
                              'team_invite_credentials','team_invite_magic_link','tpig_agreement_notice']::text[] THEN
    RAISE EXCEPTION 'tpig notice precondition: email_jobs_job_type_check is %, expected EXACTLY the 7 values of 20260639 (or this file''s own 8-value post-image on a re-run) (drift: stop and reconcile)', v;
  END IF;
  IF v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'tpig notice precondition: email_jobs_job_type_check is NOT VALIDATED - stop';
  END IF;
END
$pre$;

ALTER TABLE public.email_jobs DROP CONSTRAINT IF EXISTS email_jobs_job_type_check;
ALTER TABLE public.email_jobs ADD CONSTRAINT email_jobs_job_type_check
  CHECK (job_type IN (
    'magic_link',
    'invite',
    'reset',
    'company_referral',
    'inbound_signup_notice',
    'team_invite_magic_link',
    'team_invite_credentials',
    'tpig_agreement_notice'
  )) NOT VALID;
ALTER TABLE public.email_jobs VALIDATE CONSTRAINT email_jobs_job_type_check;

DO $post$
DECLARE
  v text[]; v_valid boolean;
BEGIN
  SELECT array_agg(m[1] ORDER BY m[1]), bool_and(c.convalidated) INTO v, v_valid
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.email_jobs'::regclass
     AND c.conname = 'email_jobs_job_type_check';
  IF v IS DISTINCT FROM ARRAY['company_referral','inbound_signup_notice','invite','magic_link','reset',
                              'team_invite_credentials','team_invite_magic_link','tpig_agreement_notice']::text[] THEN
    RAISE EXCEPTION 'tpig notice postcondition: email_jobs_job_type_check is %, expected EXACTLY the 8 values', v;
  END IF;
  IF v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'tpig notice postcondition: email_jobs_job_type_check is not validated';
  END IF;
  RAISE NOTICE 'tpig notice: email_jobs_job_type_check is exactly 8 values, validated.';
END
$post$;

COMMIT;
