-- ============================================================================
-- 20270316000060  salesnav_company_admin_seat_attestation  (reserved by virality-82, scripts/migrations/version-reservations.json)
--                 Owner decision 2026-12-04 (D-3 changed): "Company admin attests seats". Design:
--                 round32/SN-COMPANY-ADMIN-SEAT-ATTESTATION-DESIGN.md (accepted; owner answers (a) company admin only, no
--                 member self-attestation; (b) a Super Admin revoke is STICKY; (c) 365-day default, the 400 cap, lapse on
--                 an agreement withdrawal or version change).
--                 LOCAL implementation: applying it anywhere is a SEPARATE owner approval.
--
-- 050 (bf14a14d...) is APPLIED in production and is NOT edited. This file is EXPAND-ONLY on top of it:
--   * salesnav_account_eligibility: mechanism CHECK = 'super_admin_seat_evidence' -> IN (+ 'company_admin_seat_attestation');
--     actor_role CHECK = 'super_admin' -> IN ('super_admin', 'company_admin') (same constraint NAMES; NOT VALID + VALIDATE);
--     five NULLABLE columns: tpig_consent_record_id, agreement_version, consent_text_version, consent_text_hash, revoked_role;
--     CHECKs that bind ONLY the new mechanism (its attestation fields) and the new columns' formats.
--   * salesnav_eligibility_stamp_trg: CREATE OR REPLACE with 050's body VERBATIM plus ADDED lines only: the
--     mechanism <-> role pairing on INSERT / a new reference (the pairing 050's actor CHECK implied), the mechanism changes
--     only with a new reference, a same-reference renewal only by the mechanism's own role, the STICKY Super Admin revoke,
--     revoked_role stamped by the server, and attestation fields cleared on Super Admin evidence. G-SEATS060-D1: a Super
--     Admin RE-revoke of a record a Company Admin revoked makes it a Super Admin (sticky) revoke (G60-1), and a write by
--     any other role never replaces a Super Admin revoker's revoked_by (V-3 / F-5). prior_refs, rules 3/4/5,
--     Q1 and every HINT are unchanged (C:/tmp/sn-seats-evidence/050-vs-060-functions.md).
--   * salesnav_allowance_limits: CREATE OR REPLACE with 050's body VERBATIM plus ADDED lines only: a Company Admin
--     attestation counts only while its TPIG acceptance (consent_records) is the company's ACTIVE, NEWEST acceptance of
--     an APPROVED Sales Navigator agreement at the attested version; otherwise 'lapsed' (refusal
--     attestation_agreement_lapsed). The super_admin_seat_evidence path is byte-identical. Usage is still read FIRST.
--   * NO new tables, NO new functions (so 050's own rollback still drops everything), NO grant changes.
-- Nothing 050 allows today is narrowed: both widened CHECKs still contain 050's values; the new columns are nullable;
-- the new CHECKs bind only the new mechanism; a 050-era write passes every added trigger line (a super_admin writes
-- super_admin_seat_evidence; revoked rows from before 060 count as Super Admin revokes, which only a Super Admin could
-- make); limits answers 050-era rows exactly as before. Proof: 050's full PG17 replay re-run with 060 applied.
-- Rollback: rollbacks/salesnav_company_admin_seat_attestation_rollback.sql (restores 050's pre-image verbatim).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  -- 050 present, in its applied shape
  IF to_regclass('public.salesnav_account_eligibility') IS NULL
     OR to_regprocedure('public.salesnav_eligibility_stamp_trg()') IS NULL
     OR to_regprocedure('public.salesnav_allowance_limits(uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'SNCA preflight: 20270316000050 salesnav_daily_allowance is not applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_prior_refs_bound'
                  AND conrelid = 'public.salesnav_account_eligibility'::regclass) THEN
    RAISE EXCEPTION 'SNCA preflight: 050 is not at its applied shape (prior_refs bound missing)';
  END IF;
  -- refuse a re-apply: any 060 column already there
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'salesnav_account_eligibility'
              AND column_name IN ('tpig_consent_record_id', 'agreement_version', 'consent_text_version', 'consent_text_hash', 'revoked_role')) THEN
    RAISE EXCEPTION 'SNCA preflight: salesnav_company_admin_seat_attestation objects already exist - refusing to re-apply';
  END IF;
  -- the TPIG ledger the attestation relies on, readable by service_role (limits is SECURITY INVOKER)
  IF to_regclass('public.consent_records') IS NULL THEN
    RAISE EXCEPTION 'SNCA preflight: public.consent_records (the TPIG ledger) is missing';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'consent_records'
       AND column_name IN ('id', 'organization_id', 'capability', 'platform', 'consent_version', 'granted_at', 'revoked_at', 'metadata')) <> 8 THEN
    RAISE EXCEPTION 'SNCA preflight: consent_records lacks a column the attestation check reads';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.consent_records', 'SELECT') THEN
    RAISE EXCEPTION 'SNCA preflight: service_role cannot SELECT consent_records (limits runs as the caller)';
  END IF;
END
$preflight$;

-- LOCK in the reserve's order (G-5): usage, reservations, then the eligibility table this file alters
LOCK TABLE public.salesnav_company_allowance_usage, public.salesnav_allowance_reservations IN SHARE MODE;
LOCK TABLE public.salesnav_account_eligibility IN ACCESS EXCLUSIVE MODE;

-- 1. widen the two CHECKs (same names; every existing value stays valid)
ALTER TABLE public.salesnav_account_eligibility DROP CONSTRAINT salesnav_account_eligibility_mechanism;
ALTER TABLE public.salesnav_account_eligibility ADD CONSTRAINT salesnav_account_eligibility_mechanism
  CHECK (mechanism IN ('super_admin_seat_evidence', 'company_admin_seat_attestation')) NOT VALID;
ALTER TABLE public.salesnav_account_eligibility VALIDATE CONSTRAINT salesnav_account_eligibility_mechanism;
ALTER TABLE public.salesnav_account_eligibility DROP CONSTRAINT salesnav_account_eligibility_actor;
ALTER TABLE public.salesnav_account_eligibility ADD CONSTRAINT salesnav_account_eligibility_actor
  CHECK (actor_role IN ('super_admin', 'company_admin')) NOT VALID;
ALTER TABLE public.salesnav_account_eligibility VALIDATE CONSTRAINT salesnav_account_eligibility_actor;

-- 2. the attestation's record (all NULL for Super Admin evidence)
ALTER TABLE public.salesnav_account_eligibility
  ADD COLUMN IF NOT EXISTS tpig_consent_record_id uuid NULL,
  ADD COLUMN IF NOT EXISTS agreement_version      text NULL,
  ADD COLUMN IF NOT EXISTS consent_text_version   text NULL,
  ADD COLUMN IF NOT EXISTS consent_text_hash      text NULL,
  ADD COLUMN IF NOT EXISTS revoked_role           text NULL;
ALTER TABLE public.salesnav_account_eligibility
  ADD CONSTRAINT salesnav_account_eligibility_attestation_fields CHECK (
    mechanism <> 'company_admin_seat_attestation'
    OR (tpig_consent_record_id IS NOT NULL AND agreement_version IS NOT NULL
        AND consent_text_version IS NOT NULL AND consent_text_hash IS NOT NULL)),
  ADD CONSTRAINT salesnav_account_eligibility_consent_text_hash CHECK (consent_text_hash IS NULL OR consent_text_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT salesnav_account_eligibility_consent_text_version CHECK (consent_text_version IS NULL OR consent_text_version ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  ADD CONSTRAINT salesnav_account_eligibility_agreement_version CHECK (agreement_version IS NULL OR (length(agreement_version) BETWEEN 1 AND 64)),
  ADD CONSTRAINT salesnav_account_eligibility_revoked_role CHECK (revoked_role IS NULL OR revoked_role IN ('super_admin', 'company_admin'));
COMMENT ON COLUMN public.salesnav_account_eligibility.tpig_consent_record_id IS
  '060: the company''s TPIG acceptance (consent_records.id) a company_admin_seat_attestation relies on; it lapses when that acceptance is withdrawn or superseded.';
COMMENT ON COLUMN public.salesnav_account_eligibility.revoked_role IS
  '060: the role that revoked the record (server-stamped). A super_admin revoke is sticky: only a super_admin may restore it.';

-- 3. the trigger: 050 VERBATIM + the [060] lines
CREATE OR REPLACE FUNCTION public.salesnav_eligibility_stamp_trg() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  NEW.updated_at := now();
  -- [060] PAIRING on INSERT / a NEW reference: the mechanism matches the role that records it (050's actor CHECK was
  -- super_admin only; 060 widens it, so the pairing it implied is kept here, under the same constraint name):
  --   super_admin_seat_evidence <-> super_admin, company_admin_seat_attestation <-> company_admin.
  -- (an UNKNOWN mechanism is left to 050's own CHECK, which refuses it under its own name)
  IF (TG_OP = 'INSERT' OR NEW.evidence_ref IS DISTINCT FROM OLD.evidence_ref)
     AND NEW.mechanism IN ('super_admin_seat_evidence', 'company_admin_seat_attestation')
     AND NOT ((NEW.mechanism = 'super_admin_seat_evidence' AND NEW.actor_role = 'super_admin')
           OR (NEW.mechanism = 'company_admin_seat_attestation' AND NEW.actor_role = 'company_admin')) THEN
    RAISE EXCEPTION 'SNCA eligibility: actor_role % cannot record mechanism % (salesnav_account_eligibility_actor pairing)', NEW.actor_role, NEW.mechanism
      USING ERRCODE = '23514', HINT = 'snca_actor_mechanism_pairing';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- [060] the mechanism changes only together with a NEW reference
    IF NEW.mechanism IS DISTINCT FROM OLD.mechanism AND NEW.evidence_ref IS NOT DISTINCT FROM OLD.evidence_ref THEN
      RAISE EXCEPTION 'SNCA eligibility: the mechanism can change only with a new evidence_ref'
        USING ERRCODE = '23514', HINT = 'snca_actor_mechanism_pairing';
    END IF;
    -- [060] a same-reference EXPIRY change (a re-verification) only by the role of the record's own mechanism
    IF NEW.evidence_ref IS NOT DISTINCT FROM OLD.evidence_ref AND NEW.expires_at IS DISTINCT FROM OLD.expires_at
       AND NOT ((NEW.mechanism = 'super_admin_seat_evidence' AND NEW.actor_role = 'super_admin')
             OR (NEW.mechanism = 'company_admin_seat_attestation' AND NEW.actor_role = 'company_admin')) THEN
      RAISE EXCEPTION 'SNCA eligibility: actor_role % cannot renew a % record (salesnav_account_eligibility_actor pairing)', NEW.actor_role, NEW.mechanism
        USING ERRCODE = '23514', HINT = 'snca_actor_mechanism_pairing';
    END IF;
    -- [060] owner 2026-12-04 (b): a SUPER ADMIN revoke is STICKY - only a super_admin may restore it (a new reference).
    -- A revoked row from before 060 has no revoked_role; only a Super Admin could revoke then, so it counts as one.
    IF OLD.revoked_by IS NOT NULL AND NEW.evidence_ref IS DISTINCT FROM OLD.evidence_ref
       AND coalesce(OLD.revoked_role, 'super_admin') = 'super_admin' AND NEW.actor_role IS DISTINCT FROM 'super_admin' THEN
      RAISE EXCEPTION 'SNCA eligibility: this record was revoked by a Super Admin; only a Super Admin can restore it'
        USING ERRCODE = '23514', HINT = 'snda_super_admin_revoked';
    END IF;
    -- [060] V-3 (G F-5): a same-reference write by any other role on a record a SUPER ADMIN revoked (a pre-060 revoke
    -- counts as one) keeps the Super Admin as revoked_by - the record stays revoked either way, so the write is an
    -- idempotent re-revoke and its attribution is not handed to the later writer (an un-revoke is still 050's rule 4)
    IF OLD.revoked_by IS NOT NULL AND NEW.revoked_by IS NOT NULL AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       AND NEW.evidence_ref IS NOT DISTINCT FROM OLD.evidence_ref
       AND coalesce(OLD.revoked_role, 'super_admin') = 'super_admin' AND NEW.actor_role IS DISTINCT FROM 'super_admin' THEN
      NEW.revoked_by := OLD.revoked_by;
    END IF;
  END IF;
  -- [060] Super Admin evidence carries no attestation fields (stale ones from an earlier attestation are cleared)
  IF NEW.mechanism = 'super_admin_seat_evidence' AND (TG_OP = 'INSERT' OR NEW.evidence_ref IS DISTINCT FROM OLD.evidence_ref) THEN
    NEW.tpig_consent_record_id := NULL; NEW.agreement_version := NULL; NEW.consent_text_version := NULL; NEW.consent_text_hash := NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.prior_refs := '{}';
    NEW.verified_at := now();
    NEW.revoked_at := CASE WHEN NEW.revoked_by IS NULL THEN NULL ELSE now() END;
    NEW.revoked_role := CASE WHEN NEW.revoked_by IS NULL THEN NULL ELSE NEW.actor_role END;   -- [060] who revoked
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
  -- [060] revoked_role: set by the server when a revoke happens (the revoker's role), kept while revoked, cleared on a
  -- restore; a caller value is ignored
  -- G-SEATS060-D1 G60-1: a SUPER ADMIN re-revoke (a new revoker) of an already revoked record makes it a Super Admin
  -- revoke - sticky - even when a Company Admin revoked it first
  NEW.revoked_role := CASE WHEN NEW.revoked_by IS NULL THEN NULL
                           WHEN OLD.revoked_by IS NULL THEN NEW.actor_role
                           WHEN NEW.actor_role = 'super_admin' AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN 'super_admin'
                           ELSE OLD.revoked_role END;
  RETURN NEW;
END
$fn$;

-- 4. limits: 050 VERBATIM + the [060] lines (usage still first; the super_admin_seat_evidence path unchanged)
CREATE OR REPLACE FUNCTION public.salesnav_allowance_limits(p_organization_id uuid, p_member_id text)
RETURNS TABLE (
  eligibility          text,     -- 'verified' | 'expired' | 'unverified' (no record, or revoked) | 'lapsed' [060]
  member_allowance     integer,  -- 0..200
  company_allowance    integer,  -- the aggregate, capped by the entitlement
  entitlement_daily    integer,  -- NULL = not entitled (no row, or revoked)
  refusal              text      -- NULL, or why member_allowance is 0: not_owner | company_not_entitled | company_suspended | account_suspended | not_eligible | eligibility_expired | attestation_agreement_lapsed [060]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_sn_default integer; v_sn_max integer;
  v_company record; v_acct record; v_elig record; v_owned boolean; v_entitled boolean;
  v_attest_ok boolean;                                                                                    -- [060]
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
     AND (e.mechanism = 'super_admin_seat_evidence'
          -- [060] a Company Admin attestation counts only while its TPIG acceptance is the company's ACTIVE, NEWEST
          -- acceptance of an APPROVED Sales Navigator agreement at the attested version (withdrawn / superseded -> lapsed)
          OR (e.mechanism = 'company_admin_seat_attestation' AND EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at))))
     AND e.revoked_at IS NULL AND e.expires_at > now()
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
  -- [060] the attestation's TPIG acceptance, for a company_admin_seat_attestation record only
  SELECT EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at)) INTO v_attest_ok
    FROM public.salesnav_account_eligibility e
   WHERE e.organization_id = p_organization_id AND e.member_id = p_member_id
     AND e.provider = 'linkedin' AND e.product = 'sales_navigator' AND e.mechanism = 'company_admin_seat_attestation';
  v_cat := CASE WHEN v_elig.mechanism IS DISTINCT FROM 'super_admin_seat_evidence'
                     AND v_elig.mechanism IS DISTINCT FROM 'company_admin_seat_attestation' THEN 'unverified'      -- [060] two mechanisms
                WHEN v_elig.revoked_at IS NOT NULL THEN 'unverified'
                WHEN v_elig.expires_at IS NULL OR v_elig.expires_at <= now() THEN 'expired'
                WHEN v_elig.mechanism = 'company_admin_seat_attestation' AND v_attest_ok IS NOT TRUE THEN 'lapsed'   -- [060]
                ELSE 'verified' END;

  IF NOT v_owned THEN v_refusal := 'not_owner';
  ELSIF NOT v_entitled THEN v_refusal := 'company_not_entitled';
  ELSIF coalesce(v_company.suspended, false) THEN v_refusal := 'company_suspended';
  ELSIF coalesce(v_acct.suspended, false) THEN v_refusal := 'account_suspended';
  ELSIF v_cat = 'expired' THEN v_refusal := 'eligibility_expired';
  ELSIF v_cat = 'lapsed' THEN v_refusal := 'attestation_agreement_lapsed';                               -- [060]
  ELSIF v_cat <> 'verified' THEN v_refusal := 'not_eligible';
  END IF;
  v_member := CASE WHEN v_refusal IS NOT NULL THEN 0
                   ELSE least(coalesce(v_acct.daily_allocation, v_sn_default), v_sn_max, 200) END;

  RETURN QUERY SELECT v_cat, v_member, v_company_allow, CASE WHEN v_entitled THEN v_company.entitlement_daily END, v_refusal;
END
$fn$;

-- POSTCONDITIONS (each RAISEs; both directions where it applies)
DO $verify$
DECLARE v_src text; v_n integer; v_priv text[]; v_leaked text[]; v_secdef boolean; v_config text[]; v_fn regprocedure;
BEGIN
  -- the widened CHECKs still contain 050's values (no narrowing) and nothing else
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_mechanism' AND convalidated
                  AND pg_get_constraintdef(oid) = 'CHECK ((mechanism = ANY (ARRAY[''super_admin_seat_evidence''::text, ''company_admin_seat_attestation''::text])))') THEN
    RAISE EXCEPTION 'SNCA postcondition: the mechanism CHECK must be exactly the two mechanisms (validated)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_actor' AND convalidated
                  AND pg_get_constraintdef(oid) = 'CHECK ((actor_role = ANY (ARRAY[''super_admin''::text, ''company_admin''::text])))') THEN
    RAISE EXCEPTION 'SNCA postcondition: the actor_role CHECK must be exactly super_admin / company_admin (validated)';
  END IF;
  SELECT count(*) INTO v_n FROM pg_constraint WHERE conrelid = 'public.salesnav_account_eligibility'::regclass
     AND conname IN ('salesnav_account_eligibility_attestation_fields', 'salesnav_account_eligibility_consent_text_hash',
                     'salesnav_account_eligibility_consent_text_version', 'salesnav_account_eligibility_agreement_version',
                     'salesnav_account_eligibility_revoked_role');
  IF v_n <> 5 THEN RAISE EXCEPTION 'SNCA postcondition: expected the 5 new CHECKs, found %', v_n; END IF;
  SELECT count(*) INTO v_n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'salesnav_account_eligibility'
     AND column_name IN ('tpig_consent_record_id', 'agreement_version', 'consent_text_version', 'consent_text_hash', 'revoked_role')
     AND is_nullable = 'YES';
  IF v_n <> 5 THEN RAISE EXCEPTION 'SNCA postcondition: the 5 new columns must exist and be NULLABLE (EXPAND only), found %', v_n; END IF;
  -- 050's own invariants still hold (prior_refs, its bound, the evidence_ref / expiry CHECKs)
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.salesnav_account_eligibility'::regclass
       AND conname IN ('salesnav_account_eligibility_prior_refs_bound', 'salesnav_account_eligibility_evidence_ref',
                       'salesnav_account_eligibility_expiry', 'salesnav_account_eligibility_expiry_bound',
                       'salesnav_account_eligibility_revoke_pair')) <> 5 THEN
    RAISE EXCEPTION 'SNCA postcondition: a 050 CHECK of the eligibility table is missing';
  END IF;
  -- the trigger: 050's rules (prior_refs, rule 4, Q1, the hints) AND the [060] lines
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.salesnav_eligibility_stamp_trg()'::regprocedure;
  IF v_src NOT LIKE '%NEW.prior_refs := ''{}'';%NEW.prior_refs := OLD.prior_refs;%NEW.evidence_ref = ANY (OLD.prior_refs)%NEW.prior_refs := OLD.prior_refs || OLD.evidence_ref;%' THEN
    RAISE EXCEPTION 'SNCA postcondition: the 050 prior_refs rules are not intact in the trigger';
  END IF;
  IF v_src NOT LIKE '%a new evidence_ref cannot be recorded in the same change as a revoke%'
     OR v_src NOT LIKE '%cannot be un-revoked or renewed with the same evidence_ref%'
     OR (length(v_src) - length(replace(v_src, 'snda_new_evidence_required', ''))) / length('snda_new_evidence_required') <> 3 THEN
    RAISE EXCEPTION 'SNCA postcondition: the 050 rule-4 / Q1 refusals or their hints are not intact';
  END IF;
  IF v_src NOT LIKE '%snca_actor_mechanism_pairing%' OR v_src NOT LIKE '%snda_super_admin_revoked%' OR v_src NOT LIKE '%NEW.revoked_role :=%' THEN
    RAISE EXCEPTION 'SNCA postcondition: the 060 trigger lines (pairing, sticky revoke, revoked_role) are missing';
  END IF;
  -- G-SEATS060 F-2: the Q1 CONDITION line itself, in place before its message (a disabled condition keeps the message)
  IF strpos(v_src, E'column order\n    IF NEW.revoked_by IS NOT NULL THEN\n      RAISE EXCEPTION ''SNDA eligibility: a new evidence_ref cannot be recorded in the same change as a revoke') = 0 THEN
    RAISE EXCEPTION 'SNCA postcondition: the 050 Q1 condition line is not intact';
  END IF;
  -- G-SEATS060-D1 G60-1 / V-3: the Super Admin re-revoke stamp and the kept Super Admin revoker
  IF strpos(v_src, 'WHEN NEW.actor_role = ''super_admin'' AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN ''super_admin''') = 0
     OR strpos(v_src, E'coalesce(OLD.revoked_role, ''super_admin'') = ''super_admin'' AND NEW.actor_role IS DISTINCT FROM ''super_admin'' THEN\n      NEW.revoked_by := OLD.revoked_by;') = 0 THEN
    RAISE EXCEPTION 'SNCA postcondition: the G60-1 / V-3 trigger lines are missing';
  END IF;
  SELECT count(*) INTO v_n FROM pg_trigger tg WHERE tg.tgrelid = 'public.salesnav_account_eligibility'::regclass
     AND tg.tgname = 'salesnav_account_eligibility_stamp' AND tg.tgenabled = 'O' AND (tg.tgtype & 2) = 2 AND (tg.tgtype & 20) = 20
     AND tg.tgfoid = 'public.salesnav_eligibility_stamp_trg()'::regprocedure;
  IF v_n <> 1 THEN RAISE EXCEPTION 'SNCA postcondition: the eligibility BEFORE INSERT/UPDATE trigger is not in place'; END IF;
  -- limits: usage first, both mechanisms, the TPIG check
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.salesnav_allowance_limits(uuid, text)'::regprocedure;
  IF strpos(v_src, 'FROM public.salesnav_company_allowance_usage') = 0
     OR strpos(v_src, 'FROM public.salesnav_company_allowance_usage') > strpos(v_src, 'FROM public.salesnav_allowance_policy') THEN
    RAISE EXCEPTION 'SNCA postcondition: limits must read the usage table FIRST (G-5 / D-2)';
  END IF;
  IF v_src NOT LIKE '%company_admin_seat_attestation%consent_records%' OR v_src NOT LIKE '%attestation_agreement_lapsed%' THEN
    RAISE EXCEPTION 'SNCA postcondition: limits does not apply the attestation''s TPIG acceptance';
  END IF;
  -- both functions keep 050's security shape and grants (CREATE OR REPLACE keeps the ACL; checked, not assumed)
  FOREACH v_fn IN ARRAY ARRAY['public.salesnav_allowance_limits(uuid, text)'::regprocedure, 'public.salesnav_eligibility_stamp_trg()'::regprocedure] LOOP
    SELECT p2.prosecdef, p2.proconfig INTO v_secdef, v_config FROM pg_proc p2 WHERE p2.oid = v_fn;
    IF v_secdef OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
      RAISE EXCEPTION 'SNCA postcondition: % must stay SECURITY INVOKER with the pinned search_path', v_fn;
    END IF;
    SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC')) INTO v_leaked
      FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
      LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE' AND (a.grantee = 0 OR r2.rolname IN ('anon', 'authenticated', 'authenticator'));
    IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNCA postcondition: EXECUTE on % leaked to %', v_fn, v_leaked; END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(p2.proacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE p2.oid = 'public.salesnav_allowance_limits(uuid, text)'::regprocedure AND a.privilege_type = 'EXECUTE' AND r2.rolname = 'service_role';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SNCA postcondition: service_role must still hold EXECUTE on limits'; END IF;
  -- the table grants are 050's, unchanged (no DELETE)
  SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) INTO v_priv
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE c.oid = 'public.salesnav_account_eligibility'::regclass AND r2.rolname = 'service_role';
  IF v_priv IS DISTINCT FROM ARRAY['INSERT', 'SELECT', 'UPDATE'] THEN
    RAISE EXCEPTION 'SNCA postcondition: service_role must hold exactly {INSERT,SELECT,UPDATE} on salesnav_account_eligibility, found %', v_priv;
  END IF;
  RAISE NOTICE 'SNCA: salesnav_company_admin_seat_attestation verified - 2 CHECKs widened (050 values kept), 5 nullable columns + 5 CHECKs, trigger = 050 rules + pairing / sticky revoke (incl. a Super Admin re-revoke) / revoked_role / kept Super Admin revoker, limits = 050 + the TPIG-bound attestation, grants unchanged.';
END
$verify$;

COMMIT;
