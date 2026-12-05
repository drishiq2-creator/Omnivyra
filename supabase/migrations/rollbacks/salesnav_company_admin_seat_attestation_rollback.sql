-- ROLLBACK for 20270316000060_salesnav_company_admin_seat_attestation.sql
--
-- Restores the APPLIED 050 pre-image EXACTLY: the two CHECKs back to 050's single values (same names), the five 060
-- columns and their CHECKs dropped, salesnav_eligibility_stamp_trg and salesnav_allowance_limits re-created from 050's
-- bodies VERBATIM (copied from 20270316000050_salesnav_daily_allowance.sql, bf14a14d). prior_refs, rules 3/4/5, Q1 and
-- the hints belong to 050 and are untouched in both directions.
--
-- ORDER: deploy code that no longer writes company_admin_seat_attestation FIRST (code that still does gets 23514 on
-- the restored CHECKs: nothing is written, nothing more is granted).
-- WHICH rows carry 060 data (one predicate, used by the count, the history check and the DELETE): a
-- company_admin_seat_attestation record, a record whose actor is a company_admin, a record a Company Admin revoked
-- (revoked_role = company_admin), or any non-NULL attestation field. 050's narrower CHECKs cannot hold those rows.
-- A PURE 050 Super Admin record (super_admin_seat_evidence, actor super_admin, no attestation field) is NOT 060 data
-- even when it was revoked after 060 (revoked_role = super_admin): it is never counted or deleted; dropping the
-- revoked_role column is all it needs, and its revocation and prior_refs stay (G-SEATS060 F-1).
-- GUARD 1 (no ack overrides it): it REFUSES while any 060 row holds REFERENCE HISTORY - it is revoked, or it has
-- prior_refs. Deleting such a row would erase the only record that its references were used (050's trigger consults
-- nothing but the row's own prior_refs), so a revoked or used reference could come back (D-3). 050's schema has no
-- other place to keep that history, and re-creating it as a 050 row would invent Super Admin evidence nobody
-- recorded, so the rollback refuses rather than archives.
-- GUARD 1 has NO generic remedy and is meant to FAIL CLOSED (G-SEATS060-D1 G60-6). The only way to clear a row is for a
-- Super Admin to record NEW Super Admin evidence for that account: a reference the Super Admin has actually VERIFIED.
-- Recording a made-up reference just to unblock the rollback would invent Super Admin evidence (the very thing this
-- guard exists to avoid), and a row whose prior_refs is already at 050's 100-reference cap cannot take a new reference
-- at all (23514). For such rows the rollback stays refused; that is the intended outcome, not a defect.
-- GUARD 2: it REFUSES while it would discard any other 060 row (live, no history). To discard those knowingly (they
-- are DELETEd; the audit trigger records every delete), set the acknowledgement for the SESSION before running this
-- file AS WRITTEN. RESIDUAL (G60-5): a deleted row takes its CURRENT evidence_ref with it; 050's trigger consults only
-- the row's own prior_refs, so under 050 that reference could be recorded again for the account (only the audit table
-- remembers it). Check pre-rollback-060.sql R1 / R4 before setting the ack:
--   in psql:   SET omnivyra.snca_rollback_ack = 'discard-sn-seat-attestations';   then   \i <this file>
--   or:        PGOPTIONS='-c omnivyra.snca_rollback_ack=discard-sn-seat-attestations' psql ... -f <this file>
-- The value must match EXACTLY. Never edit this file to bypass the guard.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
DECLARE v_rows bigint := 0; v_hist bigint := 0;
BEGIN
  -- lock FIRST, in the reserve's order (usage, reservations, then the eligibility table), held to COMMIT
  LOCK TABLE public.salesnav_company_allowance_usage, public.salesnav_allowance_reservations IN SHARE MODE;
  LOCK TABLE public.salesnav_account_eligibility IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'salesnav_account_eligibility' AND column_name = 'revoked_role') THEN
    RAISE EXCEPTION 'SNCA rollback: 060 is not applied (no revoked_role column) - nothing to roll back';
  END IF;
  -- 060 data (a pure 050 Super Admin row - even one revoked after 060 - is not)
  SELECT count(*) INTO v_rows FROM public.salesnav_account_eligibility e
   WHERE (e.mechanism = 'company_admin_seat_attestation' OR e.actor_role = 'company_admin' OR e.revoked_role = 'company_admin'
      OR e.tpig_consent_record_id IS NOT NULL OR e.agreement_version IS NOT NULL OR e.consent_text_version IS NOT NULL
      OR e.consent_text_hash IS NOT NULL);
  -- GUARD 1: reference history is never discarded - no ack overrides this
  SELECT count(*) INTO v_hist FROM public.salesnav_account_eligibility e
   WHERE (e.mechanism = 'company_admin_seat_attestation' OR e.actor_role = 'company_admin' OR e.revoked_role = 'company_admin'
      OR e.tpig_consent_record_id IS NOT NULL OR e.agreement_version IS NOT NULL OR e.consent_text_version IS NOT NULL
      OR e.consent_text_hash IS NOT NULL)
     AND (e.revoked_by IS NOT NULL OR cardinality(e.prior_refs) > 0);
  IF v_hist > 0 THEN
    RAISE EXCEPTION 'SNCA rollback REFUSED: % record(s) carrying 060 data hold reference history (revoked, or prior references); deleting them would let a used or revoked reference come back (D-3). The acknowledgement does not override this. First a Super Admin records NEW Super Admin evidence for each such account (and revokes it again where it must stay revoked); the record then keeps its whole history as 050 data.', v_hist;
  END IF;
  IF v_rows > 0 THEN
    IF coalesce(current_setting('omnivyra.snca_rollback_ack', true), '') = 'discard-sn-seat-attestations' THEN
      RAISE NOTICE 'SNCA rollback: acknowledged (omnivyra.snca_rollback_ack) - % live record(s) carrying 060 data (no reference history) are deleted', v_rows;
      DELETE FROM public.salesnav_account_eligibility e
       WHERE (e.mechanism = 'company_admin_seat_attestation' OR e.actor_role = 'company_admin' OR e.revoked_role = 'company_admin'
      OR e.tpig_consent_record_id IS NOT NULL OR e.agreement_version IS NOT NULL OR e.consent_text_version IS NOT NULL
      OR e.consent_text_hash IS NOT NULL)
         AND e.revoked_by IS NULL AND cardinality(e.prior_refs) = 0;     -- GUARD 1 proved none has history
    ELSE
      RAISE EXCEPTION 'SNCA rollback REFUSED: % eligibility record(s) carry 060 data (a live Company Admin attestation, or a record a Company Admin wrote) and would be discarded. To proceed knowingly: SET omnivyra.snca_rollback_ack = ''discard-sn-seat-attestations'' (or PGOPTIONS=''-c omnivyra.snca_rollback_ack=discard-sn-seat-attestations'').', v_rows;
    END IF;
  END IF;
END
$guard$;

-- 050's trigger and limits, VERBATIM (before the columns they no longer read are dropped)
CREATE OR REPLACE FUNCTION public.salesnav_eligibility_stamp_trg() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  NEW.updated_at := now();
  IF TG_OP = 'INSERT' THEN
    NEW.prior_refs := '{}';
    NEW.verified_at := now();
    NEW.revoked_at := CASE WHEN NEW.revoked_by IS NULL THEN NULL ELSE now() END;
    RETURN NEW;
  END IF;
  NEW.prior_refs := OLD.prior_refs;
  IF NEW.evidence_ref IS NOT DISTINCT FROM OLD.evidence_ref THEN
    IF OLD.revoked_by IS NOT NULL THEN
      IF NEW.revoked_by IS NULL OR NEW.revoked_at IS NULL OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'SNDA eligibility: a revoked seat-evidence record cannot be un-revoked or renewed with the same evidence_ref; record NEW evidence (a reference never used before for this account)'
          USING ERRCODE = '23514', HINT = 'snda_new_evidence_required';
      END IF;
      NEW.verified_at := OLD.verified_at;
      NEW.revoked_at := OLD.revoked_at;
    ELSE
      NEW.verified_at := CASE WHEN NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN now() ELSE OLD.verified_at END;
      NEW.revoked_at := CASE WHEN NEW.revoked_by IS NULL THEN NULL ELSE now() END;
    END IF;
  ELSE
    -- G-SNDA-D3 Q1: a new reference and a revoke in ONE change would leave the outcome to the caller's column order
    IF NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'SNDA eligibility: a new evidence_ref cannot be recorded in the same change as a revoke; restore with revoked_by = NULL, or revoke separately'
        USING ERRCODE = '23514', HINT = 'snda_new_evidence_required';
    END IF;
    IF NEW.evidence_ref = ANY (OLD.prior_refs) THEN
      RAISE EXCEPTION 'SNDA eligibility: evidence_ref % was used before for this account (prior_refs); a previously used reference can never be reused', NEW.evidence_ref
        USING ERRCODE = '23514', HINT = 'snda_new_evidence_required';
    END IF;
    NEW.prior_refs := OLD.prior_refs || OLD.evidence_ref;
    NEW.verified_at := now();
    NEW.revoked_by := NULL;
    NEW.revoked_at := NULL;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION public.salesnav_allowance_limits(p_organization_id uuid, p_member_id text)
RETURNS TABLE (
  eligibility          text,     -- 'verified' | 'expired' | 'unverified' (no record, or revoked) - seat evidence only
  member_allowance     integer,  -- 0..200
  company_allowance    integer,  -- the aggregate, capped by the entitlement
  entitlement_daily    integer,  -- NULL = not entitled (no row, or revoked)
  refusal              text      -- NULL, or why member_allowance is 0: not_owner | company_not_entitled | company_suspended | account_suspended | not_eligible | eligibility_expired
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_sn_default integer; v_sn_max integer;
  v_company record; v_acct record; v_elig record; v_owned boolean; v_entitled boolean;
  v_sum bigint; v_member integer; v_company_allow integer; v_refusal text := NULL; v_cat text;
BEGIN
  IF p_organization_id IS NULL OR p_member_id IS NULL OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$' THEN
    RAISE EXCEPTION 'salesnav_allowance_limits: invalid arguments' USING ERRCODE = '22023';
  END IF;
  -- G-SNDA-D1 D-2: LOCK ORDER - the company USAGE table first, exactly as the rollback locks (usage, reservations,
  -- eligibility, account, company, policy, audit). A reader that took the policy / company / eligibility tables first
  -- and then waited on one the rollback already held deadlocked against an acknowledged rollback (G's probe).
  PERFORM 1 FROM public.salesnav_company_allowance_usage q WHERE q.organization_id = p_organization_id LIMIT 1;
  -- the policy in force for eligible Sales Navigator accounts. Owner 2026-12-04: NO row -> 200 contacts per account per
  -- day (default 200, max 200); an explicit row keeps its own values (bounded 0 <= default <= max <= 200 by CHECK).
  SELECT p.default_daily, p.max_daily INTO v_sn_default, v_sn_max
    FROM public.salesnav_allowance_policy p
   WHERE p.provider = 'linkedin' AND p.product = 'sales_navigator' AND p.eligibility_category = 'sales_navigator'
     AND p.effective_from <= now()
   ORDER BY p.effective_from DESC LIMIT 1;
  v_sn_default := coalesce(v_sn_default, 200);
  v_sn_max := least(coalesce(v_sn_max, 200), 200);

  SELECT c.entitlement_daily, c.suspended, c.revoked_at INTO v_company
    FROM public.salesnav_company_allowance c
   WHERE c.organization_id = p_organization_id AND c.provider = 'linkedin' AND c.product = 'sales_navigator';

  -- the aggregate: every account the company OWNS (073) with VALID seat evidence (unrevoked, unexpired), not
  -- suspended, at its effective allocation (no allocation row = the policy default)
  SELECT coalesce(sum(least(coalesce(a.daily_allocation, v_sn_default), v_sn_max, 200)), 0) INTO v_sum
    FROM public.salesnav_account_eligibility e
    JOIN public.salesnav_member_owner o ON o.member_id = e.member_id AND o.organization_id = e.organization_id
    LEFT JOIN public.salesnav_account_allowance a
      ON a.organization_id = e.organization_id AND a.member_id = e.member_id AND a.provider = e.provider AND a.product = e.product
   WHERE e.organization_id = p_organization_id AND e.provider = 'linkedin' AND e.product = 'sales_navigator'
     AND e.mechanism = 'super_admin_seat_evidence' AND e.revoked_at IS NULL AND e.expires_at > now()
     AND NOT coalesce(a.suspended, false);
  -- owner 2026-12-04: no entitlement row, or a revoked one -> NOT entitled -> 0 (fail closed; was: uncapped aggregate)
  v_entitled := v_company.entitlement_daily IS NOT NULL AND v_company.revoked_at IS NULL;
  v_company_allow := CASE WHEN NOT v_entitled THEN 0
                          WHEN coalesce(v_company.suspended, false) THEN 0
                          ELSE least(v_sum, v_company.entitlement_daily)::integer END;

  SELECT EXISTS (SELECT 1 FROM public.salesnav_member_owner o
                  WHERE o.member_id = p_member_id AND o.organization_id = p_organization_id) INTO v_owned;
  SELECT a.daily_allocation, a.suspended INTO v_acct
    FROM public.salesnav_account_allowance a
   WHERE a.organization_id = p_organization_id AND a.member_id = p_member_id
     AND a.provider = 'linkedin' AND a.product = 'sales_navigator';
  -- G-3: eligible ONLY with a seat-evidence record that is unrevoked and unexpired NOW. A missing record, a NULL or
  -- other mechanism, a revoke or expires_at <= now() is INELIGIBLE (0).
  SELECT e.mechanism, e.expires_at, e.revoked_at INTO v_elig
    FROM public.salesnav_account_eligibility e
   WHERE e.organization_id = p_organization_id AND e.member_id = p_member_id
     AND e.provider = 'linkedin' AND e.product = 'sales_navigator';
  v_cat := CASE WHEN v_elig.mechanism IS DISTINCT FROM 'super_admin_seat_evidence' OR v_elig.revoked_at IS NOT NULL THEN 'unverified'
                WHEN v_elig.expires_at IS NULL OR v_elig.expires_at <= now() THEN 'expired'
                ELSE 'verified' END;

  IF NOT v_owned THEN v_refusal := 'not_owner';
  ELSIF NOT v_entitled THEN v_refusal := 'company_not_entitled';
  ELSIF coalesce(v_company.suspended, false) THEN v_refusal := 'company_suspended';
  ELSIF coalesce(v_acct.suspended, false) THEN v_refusal := 'account_suspended';
  ELSIF v_cat = 'expired' THEN v_refusal := 'eligibility_expired';
  ELSIF v_cat <> 'verified' THEN v_refusal := 'not_eligible';
  END IF;
  v_member := CASE WHEN v_refusal IS NOT NULL THEN 0
                   ELSE least(coalesce(v_acct.daily_allocation, v_sn_default), v_sn_max, 200) END;

  RETURN QUERY SELECT v_cat, v_member, v_company_allow, CASE WHEN v_entitled THEN v_company.entitlement_daily END, v_refusal;
END
$fn$;

ALTER TABLE public.salesnav_account_eligibility
  DROP CONSTRAINT salesnav_account_eligibility_attestation_fields,
  DROP CONSTRAINT salesnav_account_eligibility_consent_text_hash,
  DROP CONSTRAINT salesnav_account_eligibility_consent_text_version,
  DROP CONSTRAINT salesnav_account_eligibility_agreement_version,
  DROP CONSTRAINT salesnav_account_eligibility_revoked_role;
ALTER TABLE public.salesnav_account_eligibility
  DROP COLUMN tpig_consent_record_id, DROP COLUMN agreement_version, DROP COLUMN consent_text_version,
  DROP COLUMN consent_text_hash, DROP COLUMN revoked_role;
ALTER TABLE public.salesnav_account_eligibility DROP CONSTRAINT salesnav_account_eligibility_mechanism;
ALTER TABLE public.salesnav_account_eligibility ADD CONSTRAINT salesnav_account_eligibility_mechanism
  CHECK (mechanism = 'super_admin_seat_evidence');
ALTER TABLE public.salesnav_account_eligibility DROP CONSTRAINT salesnav_account_eligibility_actor;
ALTER TABLE public.salesnav_account_eligibility ADD CONSTRAINT salesnav_account_eligibility_actor
  CHECK (actor_role = 'super_admin');

DO $verify$
DECLARE v_src text;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'salesnav_account_eligibility'
              AND column_name IN ('tpig_consent_record_id', 'agreement_version', 'consent_text_version', 'consent_text_hash', 'revoked_role')) THEN
    RAISE EXCEPTION 'SNCA rollback postcondition: a 060 column still exists';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_mechanism'
                  AND pg_get_constraintdef(oid) = 'CHECK ((mechanism = ''super_admin_seat_evidence''::text))')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_actor'
                  AND pg_get_constraintdef(oid) = 'CHECK ((actor_role = ''super_admin''::text))') THEN
    RAISE EXCEPTION 'SNCA rollback postcondition: the 050 CHECKs are not restored exactly';
  END IF;
  -- G-SEATS060 F-2: the restored bodies are 050's EXACTLY - md5(prosrc) of the APPLIED 050 file (bf14a14d...14ab)
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.salesnav_eligibility_stamp_trg()'::regprocedure;
  IF v_src IS NULL OR md5(v_src) <> 'b125d14f26d9db40ac236d75f1d0a44e' THEN
    RAISE EXCEPTION 'SNCA rollback postcondition: the trigger is not 050''s (md5 %)', md5(v_src);
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.salesnav_allowance_limits(uuid, text)'::regprocedure;
  IF v_src IS NULL OR md5(v_src) <> '6d929bf774e6a083e4bdd48153cd9caf' THEN
    RAISE EXCEPTION 'SNCA rollback postcondition: limits is not 050''s (md5 %)', md5(v_src);
  END IF;
END
$verify$;

COMMIT;
