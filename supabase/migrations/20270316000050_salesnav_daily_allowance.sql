-- ============================================================================
-- 20270316000050  salesnav_daily_allowance  (reserved by virality-82, scripts/migrations/version-reservations.json)
--                 Package G of round32/OWNER-BRIEF-20261203-SN-COMPLETE-DELIVERY.md (section 10): the REVISED daily
--                 allowance. SUPERSEDES 20270316000040 salesnav_company_daily_cap (300/600 company cap), which was
--                 NEVER APPLIED anywhere and is RETIRED (its version is spent, not reusable; its file is removed).
--                 LOCAL implementation: applying it anywhere is a SEPARATE owner approval.
--
-- POLICY (owner, 2026-12-03):
--  - eligibility = Super Admin SEAT EVIDENCE only (owner decision 2026-12-04, G review G-3): a record per (company,
--    member) with mechanism 'super_admin_seat_evidence', verified_by, an evidence REFERENCE, verified_at and expires_at;
--  - a free LinkedIn account has no seat evidence: 0, never extracts;
--  - an eligible Sales Navigator account: no central policy row -> 200 contacts (imported leads) per UTC day (owner
--    2026-12-04); an explicit policy row keeps its own default / max; ABSOLUTE per-account ceiling 200 (CHECK);
--  - no record, a revoked record or expires_at <= now(): 0 (fail closed); nothing reports verified without a valid one;
--  - the Super Admin sets the central policy (default and max per provider / product / eligibility category) within
--    the approved bounds (CHECK 0 <= default <= max <= 200; the free category's max is 0), effective-dated;
--  - the Company Admin sets per-account allocations within [0 .. the policy max] (the database applies least());
--  - the COMPANY daily allowance = the SUM of its eligible, unsuspended, OWNED accounts' effective allocations, capped
--    by the company's subscription entitlement; NO entitlement row (or a revoked one) = 0 (owner 2026-12-04, fail
--    closed: company_not_entitled);
--  - an account can NEVER exceed its own allocation, even when other accounts leave theirs unused;
--  - suspension (company or account) gives 0.
--  These are INTERNAL commercial / resource limits. They authorise nothing: the tenant flags, the legal stops, TPIG,
--  the binding / ownership checks, provider authorisation and every provider restriction are decided elsewhere and
--  take precedence; this file can only LOWER what is read.
--
-- COUNTERS (reuse): the per-member count is 074's salesnav_daily_quota (APPLIED, unchanged; its CHECK consumed <= 200
-- is the absolute ceiling). The company count is a new per-(company, UTC day) row. Both are consumed in ONE
-- transaction by salesnav_allowance_reserve, ALL-OR-NOTHING (040's combined-consume design, kept).
-- UNIT: imported leads only (p_unit = 'imported_lead', CHECKed). Search result pages and profile views are NOT this
-- unit and can never be charged here; a future unit needs its own counter.
--
-- IDEMPOTENT RESERVATIONS (usage_meter_claims pattern, 20270315000040): every reservation carries a caller key
-- (the loop uses salesnav_run:<run id>:page:<page index>). The first GRANT under a key is recorded in
-- salesnav_allowance_reservations (immutable: no UPDATE / DELETE grant). The same key again - a lost response, a
-- retried request, a re-issued page - returns the ORIGINAL grant (replayed = true) and charges NOTHING. A refusal
-- records nothing (nothing was charged), so a retry after a refusal is decided afresh. A key reused for another
-- member or unit is an error (the caller grants 0).
--
-- ATOMIC: under 074's owner-row FOR SHARE lock, the function locks the company's count row for the day FIRST (every
-- reservation of a company, including two attempts with one key, serialises there), reads the key, then locks the
-- member's 074 row (order: company, member - as 040; 074's own function locks only the member row: no cycle).
--
-- RECONCILIATION: salesnav_allowance_reconcile(org, day) compares the reservation ledger with both counters, per
-- member and for the company. Drift > 0 on a member row means a write that bypassed this function (an OLD process
-- calling 074's salesnav_consume_daily_quota during a rolling deploy, or another company the same day after a
-- transfer); drift < 0 is impossible by construction and is a defect.
--
-- CONFIGURATION AUDIT: every INSERT / UPDATE / DELETE on the four configuration tables writes one append-only row to
-- salesnav_allowance_config_audit (who = updated_by, role, when, old -> new as jsonb) through a SECURITY DEFINER
-- trigger; service_role can only READ the audit (it cannot forge, edit or delete history).
--
-- ROLLING DEPLOY (as 040's L-1): until every web instance and Railway worker runs the code that calls
-- salesnav_allowance_reserve, an OLD process still calls 074's salesnav_consume_daily_quota (member count only, the
-- member cap the old code passes, no eligibility, no company count). Mitigation (operational, not in this file):
-- apply, then deploy off-peak with every Sales Navigator transport paused (the legal stop is in force today) until the
-- old instances are gone. Revoking 074's EXECUTE would close the window but stop every old process; NOT done here.
--
-- Additive only: seven new tables, eight new functions (four of them trigger functions), seven triggers. 074 objects are
-- NOT changed. The service writes these with a SERVER-RESOLVED actor (G-2: allowanceActor.ts), never a caller's role.
-- No person data: organization id, opaque canonical member id (074), counts, actor uuids.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF to_regclass('public.salesnav_allowance_policy') IS NOT NULL
     OR to_regclass('public.salesnav_company_allowance') IS NOT NULL
     OR to_regclass('public.salesnav_account_allowance') IS NOT NULL
     OR to_regclass('public.salesnav_account_eligibility') IS NOT NULL
     OR to_regclass('public.salesnav_company_allowance_usage') IS NOT NULL
     OR to_regclass('public.salesnav_allowance_reservations') IS NOT NULL
     OR to_regclass('public.salesnav_allowance_config_audit') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_reserve(uuid, text, date, integer, text, text)') IS NOT NULL
     OR to_regprocedure('public.salesnav_allowance_limits(uuid, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'SNDA preflight: salesnav_daily_allowance objects already exist - refusing to re-apply';
  END IF;
  -- the SUPERSEDED 040 design must not coexist with this one (it was never applied; if it is found, stop and ask)
  IF to_regclass('public.salesnav_company_daily_quota') IS NOT NULL
     OR to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL
     OR to_regprocedure('public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'SNDA preflight: objects of the SUPERSEDED 20270316000040 (salesnav_company_daily_cap) exist - it was never meant to be applied; roll it back first';
  END IF;
  IF to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'SNDA preflight: public.companies is missing';
  END IF;
  IF to_regprocedure('auth.role()') IS NULL THEN
    RAISE EXCEPTION 'SNDA preflight: auth.role() is missing - the house service_role policy cannot be expressed';
  END IF;
  IF to_regclass('public.salesnav_member_owner') IS NULL THEN
    RAISE EXCEPTION 'SNDA preflight: public.salesnav_member_owner (073) is missing';
  END IF;
  IF to_regclass('public.salesnav_daily_quota') IS NULL
     OR to_regprocedure('public.salesnav_consume_daily_quota(uuid, text, date, integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'SNDA preflight: 074 (salesnav_daily_quota + salesnav_consume_daily_quota) is missing';
  END IF;
  -- the member count must be the RE-KEYED 074 shape (per member, no organization_id) with its 0..200 bound
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_daily_quota'::regclass AND contype = 'p'
                  AND pg_get_constraintdef(oid) = 'PRIMARY KEY (member_id, usage_day)') THEN
    RAISE EXCEPTION 'SNDA preflight: salesnav_daily_quota is not keyed (member_id, usage_day)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_daily_quota'::regclass
                  AND conname = 'salesnav_daily_quota_consumed_bounds'
                  AND pg_get_constraintdef(oid) = 'CHECK (((consumed >= 0) AND (consumed <= 200)))') THEN
    RAISE EXCEPTION 'SNDA preflight: salesnav_daily_quota.consumed is not bounded 0..200 (the absolute per-account ceiling)';
  END IF;
END
$preflight$;

-- 1. the CENTRAL POLICY (Super Admin). Effective-dated and append-only: the row with the latest effective_from <= now()
--    for (provider, product, category) is in force; none -> the owner default (200 / 200, owner 2026-12-04; free 0 / 0).
CREATE TABLE IF NOT EXISTS public.salesnav_allowance_policy (   -- the preflight already refused existing objects
  provider             text        NOT NULL CONSTRAINT salesnav_allowance_policy_provider CHECK (provider = 'linkedin'),
  product              text        NOT NULL CONSTRAINT salesnav_allowance_policy_product CHECK (product = 'sales_navigator'),
  eligibility_category text        NOT NULL
    CONSTRAINT salesnav_allowance_policy_category CHECK (eligibility_category IN ('linkedin_free', 'sales_navigator')),
  default_daily        integer     NOT NULL,
  max_daily            integer     NOT NULL,
  effective_from       timestamptz NOT NULL,
  updated_by           uuid        NOT NULL,
  actor_role           text        NOT NULL CONSTRAINT salesnav_allowance_policy_actor CHECK (actor_role = 'super_admin'),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salesnav_allowance_policy_pkey PRIMARY KEY (provider, product, eligibility_category, effective_from),
  -- the APPROVED BOUNDS: 0 <= default <= max <= 200 (the absolute per-account ceiling)
  CONSTRAINT salesnav_allowance_policy_bounds CHECK (default_daily >= 0 AND default_daily <= max_daily AND max_daily <= 200),
  -- free accounts never extract
  CONSTRAINT salesnav_allowance_policy_free_zero CHECK (eligibility_category <> 'linkedin_free' OR max_daily = 0)
);
COMMENT ON TABLE public.salesnav_allowance_policy IS
  'Sales Navigator central allowance policy (Super Admin), effective-dated, append-only. Bounds 0 <= default <= max <= '
  '200; free accounts max 0. No row in force = the owner default (sales_navigator 200/200, owner 2026-12-04). Internal limit only: it '
  'authorises nothing.';

-- 2. the COMPANY (Super Admin): subscription entitlement and suspension. Current state, one row. Owner 2026-12-04: NO
--    row, or a REVOKED one, means the company is NOT ENTITLED - it reads nothing (fail closed, company_not_entitled).
CREATE TABLE IF NOT EXISTS public.salesnav_company_allowance (   -- the preflight already refused existing objects
  organization_id   uuid        NOT NULL
    CONSTRAINT salesnav_company_allowance_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  provider          text        NOT NULL CONSTRAINT salesnav_company_allowance_provider CHECK (provider = 'linkedin'),
  product           text        NOT NULL CONSTRAINT salesnav_company_allowance_product CHECK (product = 'sales_navigator'),
  entitlement_daily integer     NOT NULL
    CONSTRAINT salesnav_company_allowance_entitlement_bounds CHECK (entitlement_daily >= 0 AND entitlement_daily <= 100000),
  suspended         boolean     NOT NULL DEFAULT false,
  effective_from    timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid        NOT NULL,
  actor_role        text        NOT NULL CONSTRAINT salesnav_company_allowance_actor CHECK (actor_role = 'super_admin'),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  revoked_at        timestamptz NULL,
  revoked_by        uuid        NULL,
  CONSTRAINT salesnav_company_allowance_pkey PRIMARY KEY (organization_id, provider, product),
  CONSTRAINT salesnav_company_allowance_revoke_pair CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
COMMENT ON TABLE public.salesnav_company_allowance IS
  'Sales Navigator company entitlement (daily) and suspension, set by a Super Admin. No row or a revoked row = NOT '
  'entitled (0, fail closed). Entitled: the sum of its eligible accounts'' allocations, capped by entitlement_daily.';

-- 3. the ACCOUNT: allocation (Company Admin of the owning company / Super Admin, 0..200; NULL = the policy default) and
--    suspension. Current state, one row per (company, member). It carries NO eligibility: that is 3b, seat evidence.
CREATE TABLE IF NOT EXISTS public.salesnav_account_allowance (   -- the preflight already refused existing objects
  organization_id       uuid        NOT NULL
    CONSTRAINT salesnav_account_allowance_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  member_id             text        NOT NULL
    CONSTRAINT salesnav_account_allowance_member_canonical CHECK (member_id ~ '^ACoAA[A-Za-z0-9_-]{10,80}$'),
  provider              text        NOT NULL CONSTRAINT salesnav_account_allowance_provider CHECK (provider = 'linkedin'),
  product               text        NOT NULL CONSTRAINT salesnav_account_allowance_product CHECK (product = 'sales_navigator'),
  daily_allocation      integer     NULL
    CONSTRAINT salesnav_account_allowance_allocation_bounds CHECK (daily_allocation IS NULL OR (daily_allocation >= 0 AND daily_allocation <= 200)),
  suspended             boolean     NOT NULL DEFAULT false,
  effective_from        timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid        NOT NULL,
  actor_role            text        NOT NULL
    CONSTRAINT salesnav_account_allowance_actor CHECK (actor_role IN ('super_admin', 'company_admin')),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salesnav_account_allowance_pkey PRIMARY KEY (organization_id, member_id, provider, product)
);
COMMENT ON TABLE public.salesnav_account_allowance IS
  'Sales Navigator per-account allocation (0..200, NULL = policy default; capped by the policy max in '
  'salesnav_allowance_limits) and suspension. Eligibility is NOT here: salesnav_account_eligibility (seat evidence).';

-- 3b. ELIGIBILITY (owner decision 2026-12-04, G-3): Super Admin SEAT EVIDENCE is the only subscription mechanism. One
--     record per (company, member): who verified it, a REFERENCE to the evidence (never the evidence or personal data),
--     when, and until when (expires_at NOT NULL, after verified_at, within 400 days). Revoked or expired = INELIGIBLE.
--     verified_at / revoked_at / updated_at are the SERVER's clock (trigger), never the caller's.
CREATE TABLE IF NOT EXISTS public.salesnav_account_eligibility (   -- the preflight already refused existing objects
  organization_id uuid        NOT NULL
    CONSTRAINT salesnav_account_eligibility_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  member_id       text        NOT NULL
    CONSTRAINT salesnav_account_eligibility_member_canonical CHECK (member_id ~ '^ACoAA[A-Za-z0-9_-]{10,80}$'),
  provider        text        NOT NULL CONSTRAINT salesnav_account_eligibility_provider CHECK (provider = 'linkedin'),
  product         text        NOT NULL CONSTRAINT salesnav_account_eligibility_product CHECK (product = 'sales_navigator'),
  mechanism       text        NOT NULL
    CONSTRAINT salesnav_account_eligibility_mechanism CHECK (mechanism = 'super_admin_seat_evidence'),
  verified_by     uuid        NOT NULL,
  evidence_ref    text        NOT NULL
    CONSTRAINT salesnav_account_eligibility_evidence_ref CHECK (evidence_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$'),
  verified_at     timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz NULL,
  revoked_by      uuid        NULL,
  -- G-SNDA-D2: every evidence_ref this record has EVER carried before the current one. Written ONLY by the trigger
  -- (a caller value is ignored and overwritten); a reference in it can never be used again for this account.
  prior_refs      text[]      NOT NULL DEFAULT '{}',
  updated_by      uuid        NOT NULL,
  actor_role      text        NOT NULL CONSTRAINT salesnav_account_eligibility_actor CHECK (actor_role = 'super_admin'),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salesnav_account_eligibility_pkey PRIMARY KEY (organization_id, member_id, provider, product),
  CONSTRAINT salesnav_account_eligibility_expiry CHECK (expires_at > verified_at),
  CONSTRAINT salesnav_account_eligibility_expiry_bound CHECK (expires_at <= verified_at + interval '400 days'),
  CONSTRAINT salesnav_account_eligibility_revoke_pair CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT salesnav_account_eligibility_prior_refs_bound CHECK (cardinality(prior_refs) <= 100)
);
COMMENT ON TABLE public.salesnav_account_eligibility IS
  'Sales Navigator subscription eligibility by Super Admin SEAT EVIDENCE (the only mechanism). Eligible only while '
  'unrevoked and unexpired. evidence_ref is a reference (ticket / document id), never the evidence or personal data.';

-- 4. the COMPANY COUNT per (company, UTC day)
CREATE TABLE IF NOT EXISTS public.salesnav_company_allowance_usage (   -- the preflight already refused existing objects
  organization_id uuid        NOT NULL
    CONSTRAINT salesnav_company_allowance_usage_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  usage_day       date        NOT NULL,
  consumed        integer     NOT NULL DEFAULT 0
    CONSTRAINT salesnav_company_allowance_usage_consumed_bounds CHECK (consumed >= 0 AND consumed <= 1000000),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salesnav_company_allowance_usage_pkey PRIMARY KEY (organization_id, usage_day)
);
COMMENT ON TABLE public.salesnav_company_allowance_usage IS
  'Sales Navigator company daily count of imported-lead reservations per (company, UTC day). Written ONLY by '
  'salesnav_allowance_reserve (atomic with 074''s member count, all-or-nothing).';

-- 5. the RESERVATION LEDGER: one immutable row per granted key
CREATE TABLE IF NOT EXISTS public.salesnav_allowance_reservations (   -- the preflight already refused existing objects
  organization_id uuid        NOT NULL
    CONSTRAINT salesnav_allowance_reservations_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  reservation_key text        NOT NULL
    CONSTRAINT salesnav_allowance_reservations_key_shape CHECK (reservation_key ~ '^[a-z][a-z_]{2,39}:[A-Za-z0-9._:-]{1,200}$'),
  member_id       text        NOT NULL
    CONSTRAINT salesnav_allowance_reservations_member_canonical CHECK (member_id ~ '^ACoAA[A-Za-z0-9_-]{10,80}$'),
  usage_day       date        NOT NULL,
  unit            text        NOT NULL CONSTRAINT salesnav_allowance_reservations_unit CHECK (unit = 'imported_lead'),
  requested       integer     NOT NULL CONSTRAINT salesnav_allowance_reservations_requested CHECK (requested >= 1 AND requested <= 200),
  granted         integer     NOT NULL CONSTRAINT salesnav_allowance_reservations_granted CHECK (granted >= 1 AND granted <= requested),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- G-6: per usage day (a key from another day is not a replay)
  CONSTRAINT salesnav_allowance_reservations_pkey PRIMARY KEY (organization_id, reservation_key, usage_day)
);
CREATE INDEX IF NOT EXISTS salesnav_allowance_reservations_day_idx
  ON public.salesnav_allowance_reservations (organization_id, usage_day, member_id);
COMMENT ON TABLE public.salesnav_allowance_reservations IS
  'Idempotency ledger: the ORIGINAL grant per (company, reservation key). The same key never charges twice. '
  'Immutable (INSERT + SELECT only). Reconciled against both counters by salesnav_allowance_reconcile.';

-- 6. the CONFIGURATION AUDIT (append-only; written only by the SECURITY DEFINER trigger below)
CREATE TABLE IF NOT EXISTS public.salesnav_allowance_config_audit (   -- the preflight already refused existing objects
  id           bigint      GENERATED ALWAYS AS IDENTITY CONSTRAINT salesnav_allowance_config_audit_pkey PRIMARY KEY,
  config_table text        NOT NULL CONSTRAINT salesnav_allowance_config_audit_table
    CHECK (config_table IN ('salesnav_allowance_policy', 'salesnav_company_allowance', 'salesnav_account_allowance',
                           'salesnav_account_eligibility')),
  operation    text        NOT NULL CONSTRAINT salesnav_allowance_config_audit_op CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
  organization_id uuid     NULL,
  actor_id     uuid        NULL,
  actor_role   text        NULL,
  changed_at   timestamptz NOT NULL DEFAULT now(),
  old_value    jsonb       NULL,
  new_value    jsonb       NULL
);
CREATE INDEX IF NOT EXISTS salesnav_allowance_config_audit_org_idx ON public.salesnav_allowance_config_audit (organization_id, changed_at);
COMMENT ON TABLE public.salesnav_allowance_config_audit IS
  'Append-only history of every Sales Navigator allowance configuration change: who (actor_id, actor_role), when, '
  'old -> new. Written only by salesnav_allowance_config_audit_trg (SECURITY DEFINER); service_role reads only.';

-- current-state rows: effective_from / updated_at are the SERVER's clock, never the caller's
CREATE FUNCTION public.salesnav_allowance_stamp_trg() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  NEW.effective_from := now();
  NEW.updated_at := now();
  RETURN NEW;
END
$fn$;

-- company: effective_from / updated_at from the server clock; revoked_at stamped when revoked_by is set, cleared with it
CREATE FUNCTION public.salesnav_company_stamp_trg() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  NEW.effective_from := now();
  NEW.updated_at := now();
  IF NEW.revoked_by IS NULL THEN
    NEW.revoked_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.revoked_by IS NULL THEN
    NEW.revoked_at := now();
  ELSE
    NEW.revoked_at := OLD.revoked_at;
  END IF;
  RETURN NEW;
END
$fn$;

-- eligibility (G-SNDA-D1 D-3 made airtight by G-SNDA-D2; owner: restoring revoked seat evidence REQUIRES NEW EVIDENCE).
-- THE rule, once, here (the service and the route mirror it; this trigger is the authority):
--   prior_refs is ALWAYS computed here: '{}' on INSERT, OLD.prior_refs on UPDATE - a caller value is ignored.
--   INSERT                              allowed (the first record for the company + member; there is no DELETE grant).
--   UPDATE, same ref, NOT revoked       allowed: an expiry change (verified_at re-stamped) and the revoke action itself.
--   UPDATE, same ref, revoked           allowed only if it STAYS revoked with the SAME expiry; an un-revoke or an expiry
--                                       change raises 23514.
--   UPDATE, new ref                     raises 23514 if it also sets revoked_by (G-SNDA-D3 Q1: never a new ref and a
--                                       revoke in one change) or if the ref is in prior_refs (used before, EVER); otherwise
--                                       prior_refs := prior_refs || the old ref, verified_at := now(), the revoke is
--                                       cleared, and expires_at is free within the CHECKs (> verified_at, <= 400 days).
-- verified_at / revoked_at / updated_at are the SERVER's clock, never the caller's. Every refusal is SQLSTATE 23514
-- with HINT 'snda_new_evidence_required' (the service maps it by code + hint, never by message text).
-- CAP: prior_refs holds at most 100 references (CHECK salesnav_account_eligibility_prior_refs_bound); an account at the
-- cap cannot take a new reference until a DBA archives its history (the service answers EVIDENCE_HISTORY_FULL).
CREATE FUNCTION public.salesnav_eligibility_stamp_trg() RETURNS trigger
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

CREATE FUNCTION public.salesnav_allowance_config_audit_trg() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_new jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_old jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_src jsonb := coalesce(v_new, v_old);
BEGIN
  INSERT INTO public.salesnav_allowance_config_audit
    (config_table, operation, organization_id, actor_id, actor_role, old_value, new_value)
  VALUES (TG_TABLE_NAME, TG_OP, (v_src ->> 'organization_id')::uuid, (v_src ->> 'updated_by')::uuid,
          v_src ->> 'actor_role', v_old, v_new);
  RETURN NULL;
END
$fn$;

CREATE TRIGGER salesnav_company_allowance_stamp BEFORE INSERT OR UPDATE ON public.salesnav_company_allowance
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_company_stamp_trg();
CREATE TRIGGER salesnav_account_allowance_stamp BEFORE INSERT OR UPDATE ON public.salesnav_account_allowance
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_allowance_stamp_trg();
CREATE TRIGGER salesnav_allowance_policy_audit AFTER INSERT OR UPDATE OR DELETE ON public.salesnav_allowance_policy
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_allowance_config_audit_trg();
CREATE TRIGGER salesnav_company_allowance_audit AFTER INSERT OR UPDATE OR DELETE ON public.salesnav_company_allowance
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_allowance_config_audit_trg();
CREATE TRIGGER salesnav_account_allowance_audit AFTER INSERT OR UPDATE OR DELETE ON public.salesnav_account_allowance
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_allowance_config_audit_trg();
CREATE TRIGGER salesnav_account_eligibility_stamp BEFORE INSERT OR UPDATE ON public.salesnav_account_eligibility
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_eligibility_stamp_trg();
CREATE TRIGGER salesnav_account_eligibility_audit AFTER INSERT OR UPDATE OR DELETE ON public.salesnav_account_eligibility
  FOR EACH ROW EXECUTE FUNCTION public.salesnav_allowance_config_audit_trg();

-- RLS: enabled, NOT forced (the table owner runs migrations and the DEFINER trigger), the house service_role policy
ALTER TABLE public.salesnav_allowance_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_company_allowance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_account_allowance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_account_eligibility ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_company_allowance_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_allowance_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_allowance_config_audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY salesnav_allowance_policy_service_role ON public.salesnav_allowance_policy
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_company_allowance_service_role ON public.salesnav_company_allowance
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_account_allowance_service_role ON public.salesnav_account_allowance
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_account_eligibility_service_role ON public.salesnav_account_eligibility
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_company_allowance_usage_service_role ON public.salesnav_company_allowance_usage
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_allowance_reservations_service_role ON public.salesnav_allowance_reservations
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_allowance_config_audit_service_role ON public.salesnav_allowance_config_audit
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

-- REVOKE ALL (not a list: PG17 adds MAINTAIN) from every client role AND service_role, then grant only what is used.
REVOKE ALL ON TABLE public.salesnav_allowance_policy, public.salesnav_company_allowance, public.salesnav_account_allowance,
  public.salesnav_account_eligibility, public.salesnav_company_allowance_usage, public.salesnav_allowance_reservations, public.salesnav_allowance_config_audit
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON SEQUENCE public.salesnav_allowance_config_audit_id_seq FROM PUBLIC, anon, authenticated, authenticator, service_role;
-- the policy is append-only (a change is a new effective-dated row; history is never edited)
GRANT SELECT, INSERT ON TABLE public.salesnav_allowance_policy TO service_role;
-- company / account: current state, changed in place (every change audited); no DELETE (suspend instead)
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_company_allowance TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_account_allowance TO service_role;
-- eligibility: record / renew / revoke in place (audited); no DELETE (revoke instead, history kept)
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_account_eligibility TO service_role;
-- the company count: written by the reserve function (INVOKER) only; no DELETE (a deleted row hands back a full day)
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_company_allowance_usage TO service_role;
-- the ledger: immutable
GRANT SELECT, INSERT ON TABLE public.salesnav_allowance_reservations TO service_role;
-- the audit: read only (the DEFINER trigger writes it)
GRANT SELECT ON TABLE public.salesnav_allowance_config_audit TO service_role;

-- 7. the EFFECTIVE LIMITS for one (company, member) now: the single source of truth for the reserve and /status
CREATE FUNCTION public.salesnav_allowance_limits(p_organization_id uuid, p_member_id text)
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

-- 8. the IDEMPOTENT, ATOMIC reservation
CREATE FUNCTION public.salesnav_allowance_reserve(
  p_organization_id uuid,
  p_member_id       text,
  p_usage_day       date,
  p_count           integer,
  p_reservation_key text,
  p_unit            text
)
RETURNS TABLE (
  granted           integer,   -- p_count, 0 (refused), or the ORIGINAL grant on a replay
  replayed          boolean,   -- true: this key was granted before; nothing was charged now
  remaining         integer,   -- the STRICTEST remaining: least(member_remaining, company_remaining)
  member_allowance  integer,
  member_consumed   integer,
  member_remaining  integer,
  company_allowance integer,
  company_consumed  integer,
  company_remaining integer,
  refusal           text       -- NULL on a grant/replay; exhausted | not_owner | company_not_entitled | company_suspended | account_suspended | not_eligible | eligibility_expired
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_lim record; v_prior record;
  v_cc integer; v_mc integer; v_mr integer; v_cr integer;
BEGIN
  IF p_organization_id IS NULL OR p_member_id IS NULL OR p_usage_day IS NULL OR p_count IS NULL
     OR p_reservation_key IS NULL OR p_unit IS NULL
     OR p_count < 1 OR p_count > 200
     OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$'
     OR p_reservation_key !~ '^[a-z][a-z_]{2,39}:[A-Za-z0-9._:-]{1,200}$'
     OR p_unit <> 'imported_lead' THEN
    RAISE EXCEPTION 'salesnav_allowance_reserve: invalid arguments' USING ERRCODE = '22023';
  END IF;

  -- OWNERSHIP under lock (074's rule): a transfer cannot interleave; a non-owner learns nothing and writes nothing.
  PERFORM 1 FROM public.salesnav_member_owner o
   WHERE o.member_id = p_member_id AND o.organization_id = p_organization_id
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 0, false, 0, 0, 0, 0, 0, 0, 0, 'not_owner'::text;
    RETURN;
  END IF;

  -- LOCK ORDER: the company row first. Every reservation of this company - including a second attempt with the SAME
  -- key - waits here, then reads the committed key below (READ COMMITTED: a fresh snapshot per statement).
  INSERT INTO public.salesnav_company_allowance_usage (organization_id, usage_day, consumed)
  VALUES (p_organization_id, p_usage_day, 0)
  ON CONFLICT (organization_id, usage_day) DO NOTHING;
  SELECT q.consumed INTO v_cc
    FROM public.salesnav_company_allowance_usage q
   WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day
     FOR UPDATE;

  -- IDEMPOTENCY: the same key, on the SAME usage day, returns the ORIGINAL grant and charges nothing. A key used for
  -- another member or unit (on any day) is an error. G-6: a key from ANOTHER day is not a replay (it is reserved afresh
  -- for this day), and a replay re-checks the account / company state NOW: a suspended, revoked or expired account
  -- replays nothing (granted 0 with the refusal), so a stale grant can never outlive a suspension.
  PERFORM 1 FROM public.salesnav_allowance_reservations r
   WHERE r.organization_id = p_organization_id AND r.reservation_key = p_reservation_key
     AND (r.member_id IS DISTINCT FROM p_member_id OR r.unit IS DISTINCT FROM p_unit);
  IF FOUND THEN
    RAISE EXCEPTION 'salesnav_allowance_reserve: reservation key reused for another member or unit' USING ERRCODE = '22023';
  END IF;
  SELECT r.granted INTO v_prior
    FROM public.salesnav_allowance_reservations r
   WHERE r.organization_id = p_organization_id AND r.reservation_key = p_reservation_key AND r.usage_day = p_usage_day;
  IF FOUND THEN
    SELECT * INTO v_lim FROM public.salesnav_allowance_limits(p_organization_id, p_member_id);
    SELECT d.consumed INTO v_mc FROM public.salesnav_daily_quota d
     WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day;
    v_mc := coalesce(v_mc, 0);
    v_mr := greatest(0, v_lim.member_allowance - v_mc);
    v_cr := greatest(0, v_lim.company_allowance - v_cc);
    IF v_lim.refusal IS NOT NULL THEN
      RETURN QUERY SELECT 0, false, 0, v_lim.member_allowance, v_mc, v_mr, v_lim.company_allowance, v_cc, v_cr, v_lim.refusal;
      RETURN;
    END IF;
    RETURN QUERY SELECT v_prior.granted, true, least(v_mr, v_cr), v_lim.member_allowance, v_mc, v_mr,
                        v_lim.company_allowance, v_cc, v_cr, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO v_lim FROM public.salesnav_allowance_limits(p_organization_id, p_member_id);

  INSERT INTO public.salesnav_daily_quota (member_id, usage_day, consumed)
  VALUES (p_member_id, p_usage_day, 0)
  ON CONFLICT (member_id, usage_day) DO NOTHING;
  SELECT d.consumed INTO v_mc
    FROM public.salesnav_daily_quota d
   WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day
     FOR UPDATE;

  -- least() IGNORES NULL: a row (or a limit) that could not be read must never skip its limit - refuse loudly
  IF v_cc IS NULL OR v_mc IS NULL OR v_lim.member_allowance IS NULL OR v_lim.company_allowance IS NULL THEN
    RAISE EXCEPTION 'salesnav_allowance_reserve: a count or limit is missing after insert';
  END IF;

  v_mr := greatest(0, v_lim.member_allowance - v_mc);
  v_cr := greatest(0, v_lim.company_allowance - v_cc);

  IF v_lim.refusal IS NOT NULL OR p_count > least(v_mr, v_cr) THEN
    -- refused: nothing consumed, nothing recorded; the strictest remaining lets the caller retry ONCE with exactly that
    RETURN QUERY SELECT 0, false, CASE WHEN v_lim.refusal IS NULL THEN least(v_mr, v_cr) ELSE 0 END,
                        v_lim.member_allowance, v_mc, v_mr, v_lim.company_allowance, v_cc, v_cr,
                        coalesce(v_lim.refusal, 'exhausted');
    RETURN;
  END IF;

  UPDATE public.salesnav_company_allowance_usage q
     SET consumed = q.consumed + p_count, updated_at = now()
   WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day;
  UPDATE public.salesnav_daily_quota d
     SET consumed = d.consumed + p_count, updated_at = now()
   WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day;
  INSERT INTO public.salesnav_allowance_reservations
    (organization_id, reservation_key, member_id, usage_day, unit, requested, granted)
  VALUES (p_organization_id, p_reservation_key, p_member_id, p_usage_day, p_unit, p_count, p_count);

  RETURN QUERY SELECT p_count, false, least(v_mr, v_cr) - p_count, v_lim.member_allowance, v_mc + p_count, v_mr - p_count,
                      v_lim.company_allowance, v_cc + p_count, v_cr - p_count, NULL::text;
END
$fn$;

-- 9. /status: limits + today's counts, read only (no locks, no writes)
CREATE FUNCTION public.salesnav_allowance_status(p_organization_id uuid, p_member_id text, p_usage_day date)
RETURNS TABLE (
  eligibility text, member_allowance integer, member_consumed integer, member_remaining integer,
  company_allowance integer, company_consumed integer, company_remaining integer, refusal text
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE v_lim record; v_mc integer; v_cc integer;
BEGIN
  IF p_usage_day IS NULL THEN RAISE EXCEPTION 'salesnav_allowance_status: invalid arguments' USING ERRCODE = '22023'; END IF;
  -- G-SNDA-D1 D-2: the USAGE table first (the rollback's lock order), then the limits
  SELECT q.consumed INTO v_cc FROM public.salesnav_company_allowance_usage q
   WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day;
  SELECT d.consumed INTO v_mc FROM public.salesnav_daily_quota d WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day;
  SELECT * INTO v_lim FROM public.salesnav_allowance_limits(p_organization_id, p_member_id);
  v_mc := coalesce(v_mc, 0); v_cc := coalesce(v_cc, 0);
  RETURN QUERY SELECT v_lim.eligibility, v_lim.member_allowance, v_mc, greatest(0, v_lim.member_allowance - v_mc),
                      v_lim.company_allowance, v_cc, greatest(0, v_lim.company_allowance - v_cc), v_lim.refusal;
END
$fn$;

-- 10. RECONCILIATION: ledger vs counters for one company and UTC day (read only)
CREATE FUNCTION public.salesnav_allowance_reconcile(p_organization_id uuid, p_usage_day date)
RETURNS TABLE (scope text, member_id text, ledger_granted bigint, counter_consumed bigint, drift bigint)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  -- G-SNDA-D1 D-2: the USAGE table first (the rollback's lock order), before the ledger and the counters
  PERFORM 1 FROM public.salesnav_company_allowance_usage q WHERE q.organization_id = p_organization_id LIMIT 1;
  RETURN QUERY
  WITH ledger AS (
    SELECT r.member_id, sum(r.granted)::bigint AS g
      FROM public.salesnav_allowance_reservations r
     WHERE r.organization_id = p_organization_id AND r.usage_day = p_usage_day
     GROUP BY r.member_id
  ), members AS (
    SELECT o.member_id FROM public.salesnav_member_owner o WHERE o.organization_id = p_organization_id
    UNION SELECT l.member_id FROM ledger l
  )
  SELECT 'member'::text, m.member_id, coalesce(l.g, 0), coalesce(d.consumed, 0)::bigint,
         coalesce(d.consumed, 0)::bigint - coalesce(l.g, 0)
    FROM members m
    LEFT JOIN ledger l ON l.member_id = m.member_id
    LEFT JOIN public.salesnav_daily_quota d ON d.member_id = m.member_id AND d.usage_day = p_usage_day
  UNION ALL
  SELECT 'company'::text, NULL::text, coalesce((SELECT sum(l.g) FROM ledger l), 0)::bigint,
         coalesce((SELECT q.consumed FROM public.salesnav_company_allowance_usage q
                    WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day), 0)::bigint,
         coalesce((SELECT q.consumed FROM public.salesnav_company_allowance_usage q
                    WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day), 0)::bigint
           - coalesce((SELECT sum(l.g) FROM ledger l), 0)::bigint;
END
$fn$;

COMMENT ON FUNCTION public.salesnav_allowance_reserve(uuid, text, date, integer, text, text) IS
  'Idempotently and atomically reserve p_count imported leads against BOTH the account allowance (074 count) and the '
  'company aggregate allowance for one UTC day, ALL-OR-NOTHING, only when p_organization_id OWNS the member. The same '
  'reservation key returns the original grant and charges nothing. Internal limit only: it authorises nothing.';

-- EXECUTE: service_role only on the four callable functions; the trigger functions are executable by nobody
REVOKE ALL ON FUNCTION public.salesnav_allowance_limits(uuid, text) FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_allowance_reserve(uuid, text, date, integer, text, text) FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_allowance_status(uuid, text, date) FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_allowance_reconcile(uuid, date) FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_allowance_stamp_trg() FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_eligibility_stamp_trg() FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_company_stamp_trg() FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON FUNCTION public.salesnav_allowance_config_audit_trg() FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_allowance_limits(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_allowance_reserve(uuid, text, date, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_allowance_status(uuid, text, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_allowance_reconcile(uuid, date) TO service_role;

-- POSTCONDITIONS, both directions (each RAISEs; the trip input is named).
DO $verify$
DECLARE
  t text; r text; p text; f text; v_priv text[]; v_leaked text[]; v_n integer; v_rls boolean; v_force boolean;
  v_pol_roles text[]; v_qual text; v_check text; v_cmd text; v_secdef boolean; v_config text[]; v_fn regprocedure;
  v_expected jsonb := jsonb_build_object(
    'salesnav_allowance_policy',        '["INSERT","SELECT"]'::jsonb,
    'salesnav_company_allowance',       '["INSERT","SELECT","UPDATE"]'::jsonb,
    'salesnav_account_allowance',       '["INSERT","SELECT","UPDATE"]'::jsonb,
    'salesnav_account_eligibility',     '["INSERT","SELECT","UPDATE"]'::jsonb,
    'salesnav_company_allowance_usage', '["INSERT","SELECT","UPDATE"]'::jsonb,
    'salesnav_allowance_reservations',  '["INSERT","SELECT"]'::jsonb,
    'salesnav_allowance_config_audit',  '["SELECT"]'::jsonb);
BEGIN
  FOR t IN SELECT jsonb_object_keys(v_expected) LOOP
    IF to_regclass('public.' || t) IS NULL THEN RAISE EXCEPTION 'SNDA postcondition: % is missing', t; END IF;
    SELECT c.relrowsecurity, c.relforcerowsecurity INTO v_rls, v_force FROM pg_class c WHERE c.oid = ('public.' || t)::regclass;
    IF NOT v_rls THEN RAISE EXCEPTION 'SNDA postcondition: RLS must be enabled on %', t; END IF;
    IF v_force THEN RAISE EXCEPTION 'SNDA postcondition: row level security must NOT be FORCED on %', t; END IF;
    SELECT count(*) INTO v_n FROM pg_policies WHERE schemaname = 'public' AND tablename = t;
    IF v_n <> 1 THEN RAISE EXCEPTION 'SNDA postcondition: expected exactly 1 policy on %, found %', t, v_n; END IF;
    SELECT pol.roles::text[], pol.cmd, pol.qual, pol.with_check INTO v_pol_roles, v_cmd, v_qual, v_check FROM pg_policies pol
     WHERE pol.schemaname = 'public' AND pol.tablename = t AND pol.policyname = t || '_service_role';
    IF v_pol_roles IS DISTINCT FROM ARRAY['service_role'] THEN
      RAISE EXCEPTION 'SNDA postcondition: the policy on % must apply to exactly {service_role}, found %', t, v_pol_roles;
    END IF;
    IF v_cmd IS DISTINCT FROM 'ALL' THEN RAISE EXCEPTION 'SNDA postcondition: policy %_service_role must be FOR ALL, found %', t, v_cmd; END IF;
    IF v_qual IS DISTINCT FROM '(auth.role() = ''service_role''::text)' OR v_check IS DISTINCT FROM '(auth.role() = ''service_role''::text)' THEN
      RAISE EXCEPTION 'SNDA postcondition: policy %_service_role expressions drifted: USING % WITH CHECK %', t, v_qual, v_check;
    END IF;
    -- direction 1: no client role holds anything, table- or column-level, granted or effective
    SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC') || ':' || a.privilege_type) INTO v_leaked
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE c.oid = ('public.' || t)::regclass AND (a.grantee = 0 OR r2.rolname IN ('anon', 'authenticated', 'authenticator'));
    IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNDA postcondition: a client role holds a privilege on %: %', t, v_leaked; END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) THEN RAISE EXCEPTION 'SNDA postcondition: % holds % on %', r, p, t; END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, 'public.' || t, p) THEN RAISE EXCEPTION 'SNDA postcondition: % holds column-level % on %', r, p, t; END IF;
      END LOOP;
    END LOOP;
    -- direction 2: service_role holds EXACTLY what was granted
    SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) INTO v_priv
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE c.oid = ('public.' || t)::regclass AND r2.rolname = 'service_role';
    IF to_jsonb(coalesce(v_priv, ARRAY[]::text[])) IS DISTINCT FROM v_expected -> t THEN
      RAISE EXCEPTION 'SNDA postcondition: service_role must hold exactly % on %, found %', v_expected -> t, t, coalesce(v_priv::text, '{}');
    END IF;
  END LOOP;

  -- the audit sequence: no grant to anyone but the owner
  SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC')) INTO v_leaked
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE c.oid = 'public.salesnav_allowance_config_audit_id_seq'::regclass AND a.grantee <> c.relowner;
  IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNDA postcondition: the audit sequence is granted to %', v_leaked; END IF;

  -- the bounds are in the database
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_allowance_policy_bounds'
                  AND pg_get_constraintdef(oid) = 'CHECK (((default_daily >= 0) AND (default_daily <= max_daily) AND (max_daily <= 200)))') THEN
    RAISE EXCEPTION 'SNDA postcondition: the policy must be bounded 0 <= default <= max <= 200';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_allowance_policy_free_zero') THEN
    RAISE EXCEPTION 'SNDA postcondition: the free category must be pinned to max 0';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_allowance_allocation_bounds'
                  AND pg_get_constraintdef(oid) = 'CHECK (((daily_allocation IS NULL) OR ((daily_allocation >= 0) AND (daily_allocation <= 200))))') THEN
    RAISE EXCEPTION 'SNDA postcondition: the account allocation must be bounded 0..200';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_allowance_reservations_unit'
                  AND pg_get_constraintdef(oid) = 'CHECK ((unit = ''imported_lead''::text))') THEN
    RAISE EXCEPTION 'SNDA postcondition: the reservation unit must be imported_lead only';
  END IF;

  -- the callable functions: INVOKER, exact proconfig, EXECUTE service_role only (proacl, not has_function_privilege)
  FOREACH f IN ARRAY ARRAY['public.salesnav_allowance_limits(uuid, text)',
                           'public.salesnav_allowance_reserve(uuid, text, date, integer, text, text)',
                           'public.salesnav_allowance_status(uuid, text, date)',
                           'public.salesnav_allowance_reconcile(uuid, date)'] LOOP
    v_fn := to_regprocedure(f);
    IF v_fn IS NULL THEN RAISE EXCEPTION 'SNDA postcondition: % is missing', f; END IF;
    SELECT p2.prosecdef, p2.proconfig INTO v_secdef, v_config FROM pg_proc p2 WHERE p2.oid = v_fn;
    IF v_secdef THEN RAISE EXCEPTION 'SNDA postcondition: % must be SECURITY INVOKER', f; END IF;
    IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
      RAISE EXCEPTION 'SNDA postcondition: % proconfig must be exactly {search_path=pg_catalog, public, pg_temp}, found %', f, coalesce(v_config::text, '{}');
    END IF;
    SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC')) INTO v_leaked
      FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
      LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE'
       AND (a.grantee = 0 OR r2.rolname IN ('anon', 'authenticated', 'authenticator'));
    IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNDA postcondition: EXECUTE on % must not be held by %', f, v_leaked; END IF;
    SELECT count(*) INTO v_n
      FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(p2.proacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE' AND r2.rolname = 'service_role';
    IF v_n <> 1 THEN RAISE EXCEPTION 'SNDA postcondition: service_role must hold EXECUTE on %', f; END IF;
  END LOOP;

  -- the trigger functions: nobody but the owner may EXECUTE them; the audit writer is DEFINER with a pinned path
  FOREACH f IN ARRAY ARRAY['public.salesnav_allowance_stamp_trg()', 'public.salesnav_eligibility_stamp_trg()', 'public.salesnav_company_stamp_trg()',
                           'public.salesnav_allowance_config_audit_trg()'] LOOP
    v_fn := to_regprocedure(f);
    IF v_fn IS NULL THEN RAISE EXCEPTION 'SNDA postcondition: % is missing', f; END IF;
    SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC')) INTO v_leaked
      FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
      LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE' AND a.grantee <> p2.proowner;
    IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNDA postcondition: EXECUTE on % must not be held by %', f, v_leaked; END IF;
    SELECT p2.proconfig INTO v_config FROM pg_proc p2 WHERE p2.oid = v_fn;
    IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
      RAISE EXCEPTION 'SNDA postcondition: % proconfig drifted: %', f, coalesce(v_config::text, '{}');
    END IF;
  END LOOP;
  IF NOT (SELECT p2.prosecdef FROM pg_proc p2 WHERE p2.oid = 'public.salesnav_allowance_config_audit_trg()'::regprocedure) THEN
    RAISE EXCEPTION 'SNDA postcondition: the audit trigger function must be SECURITY DEFINER (service_role cannot write the audit)';
  END IF;
  SELECT count(*) INTO v_n FROM pg_trigger tg
   WHERE NOT tg.tgisinternal AND tg.tgname IN ('salesnav_allowance_policy_audit', 'salesnav_company_allowance_audit',
         'salesnav_account_allowance_audit', 'salesnav_company_allowance_stamp', 'salesnav_account_allowance_stamp',
         'salesnav_account_eligibility_stamp', 'salesnav_account_eligibility_audit')
     AND tg.tgenabled = 'O';
  IF v_n <> 7 THEN RAISE EXCEPTION 'SNDA postcondition: expected 7 enabled triggers, found %', v_n; END IF;
  -- G-SNDA-D2: prior_refs - the column, its bound, and the trigger as its only writer
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a2 JOIN pg_attrdef d ON d.adrelid = a2.attrelid AND d.adnum = a2.attnum
                  WHERE a2.attrelid = 'public.salesnav_account_eligibility'::regclass AND a2.attname = 'prior_refs'
                    AND a2.atttypid = 'text[]'::regtype AND a2.attnotnull AND pg_get_expr(d.adbin, d.adrelid) = '''{}''::text[]') THEN
    RAISE EXCEPTION 'SNDA postcondition: salesnav_account_eligibility.prior_refs must be text[] NOT NULL DEFAULT ''{}''';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_prior_refs_bound'
                  AND pg_get_constraintdef(oid) = 'CHECK ((cardinality(prior_refs) <= 100))') THEN
    RAISE EXCEPTION 'SNDA postcondition: the prior_refs bound (cardinality <= 100) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = 'public.salesnav_account_eligibility'::regclass
                  AND tg.tgname = 'salesnav_account_eligibility_stamp' AND tg.tgenabled = 'O'
                  AND (tg.tgtype & 2) = 2 AND (tg.tgtype & 20) = 20  -- BEFORE, INSERT and UPDATE
                  AND tg.tgfoid = 'public.salesnav_eligibility_stamp_trg()'::regprocedure)
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'public.salesnav_eligibility_stamp_trg()'::regprocedure)
        NOT LIKE '%NEW.prior_refs := ''{}'';%NEW.prior_refs := OLD.prior_refs;%NEW.evidence_ref = ANY (OLD.prior_refs)%NEW.prior_refs := OLD.prior_refs || OLD.evidence_ref;%' THEN
    RAISE EXCEPTION 'SNDA postcondition: the eligibility trigger must be the only writer of prior_refs (BEFORE INSERT OR UPDATE, computing it from OLD)';
  END IF;
  -- G-3: the eligibility record's CHECKs are in the database
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_mechanism'
                  AND pg_get_constraintdef(oid) = 'CHECK ((mechanism = ''super_admin_seat_evidence''::text))') THEN
    RAISE EXCEPTION 'SNDA postcondition: the eligibility mechanism must be super_admin_seat_evidence only';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_account_eligibility_expiry'
                  AND pg_get_constraintdef(oid) = 'CHECK ((expires_at > verified_at))') THEN
    RAISE EXCEPTION 'SNDA postcondition: expires_at must be after verified_at';
  END IF;

  -- 074 untouched: its function still exists with its own signature
  IF to_regprocedure('public.salesnav_consume_daily_quota(uuid, text, date, integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'SNDA postcondition: 074 salesnav_consume_daily_quota must still exist';
  END IF;

  RAISE NOTICE 'SNDA: salesnav_daily_allowance verified - 7 tables RLS on (1 service_role policy each), client roles hold nothing, service_role exact grants, bounds in CHECKs, 4 functions INVOKER with EXECUTE service_role only, audit DEFINER trigger, 074 untouched.';
END
$verify$;

COMMIT;
