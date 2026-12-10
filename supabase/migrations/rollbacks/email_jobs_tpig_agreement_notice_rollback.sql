-- ROLLBACK for 20270312000003_email_jobs_tpig_agreement_notice.sql
--
-- VALID ONLY WHILE NO 'tpig_agreement_notice' ROW EXISTS. email_jobs rows are delivery evidence (status, attempts,
-- timestamps shown on the tenant history page), so this file never deletes one; narrowing the check would fail on
-- such a row. It therefore REFUSES, with the count, when any exists - it never fails mid-way.
-- Restores the exact 7-value check of 20260639_email_jobs_async_invite_pipeline.sql, validated.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- G 1-3 (2026-12-05): the FINAL lock first, before the count. The former order (count, then SHARE ROW EXCLUSIVE, then
-- the ALTER's ACCESS EXCLUSIVE) upgraded the lock and could deadlock with the email drain (claim_email_jobs reads then
-- updates email_jobs). The drain now waits for this short transaction; on 'lock timeout' (55P03) re-run.
LOCK TABLE public.email_jobs IN ACCESS EXCLUSIVE MODE;

DO $pre$
DECLARE v_n bigint;
BEGIN
  SELECT count(*) INTO v_n FROM public.email_jobs WHERE job_type = 'tpig_agreement_notice';
  IF v_n > 0 THEN
    RAISE EXCEPTION 'tpig notice rollback REFUSED: % tpig_agreement_notice row(s) exist in email_jobs; the 8-value check must stay', v_n;
  END IF;
END
$pre$;

DO $recheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.email_jobs WHERE job_type = 'tpig_agreement_notice') THEN
    RAISE EXCEPTION 'tpig notice rollback REFUSED: a tpig_agreement_notice row appeared; the 8-value check must stay';
  END IF;
END
$recheck$;

ALTER TABLE public.email_jobs DROP CONSTRAINT IF EXISTS email_jobs_job_type_check;
ALTER TABLE public.email_jobs ADD CONSTRAINT email_jobs_job_type_check
  CHECK (job_type IN (
    'magic_link',
    'invite',
    'reset',
    'company_referral',
    'inbound_signup_notice',
    'team_invite_magic_link',
    'team_invite_credentials'
  )) NOT VALID;
ALTER TABLE public.email_jobs VALIDATE CONSTRAINT email_jobs_job_type_check;

DO $verify$
DECLARE v text[];
BEGIN
  SELECT array_agg(m[1] ORDER BY m[1]) INTO v
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.email_jobs'::regclass AND c.conname = 'email_jobs_job_type_check' AND c.convalidated;
  IF v IS DISTINCT FROM ARRAY['company_referral','inbound_signup_notice','invite','magic_link','reset',
                              'team_invite_credentials','team_invite_magic_link']::text[] THEN
    RAISE EXCEPTION 'tpig notice rollback postcondition: check is %, expected the 7 values, validated', v;
  END IF;
END
$verify$;

COMMIT;
