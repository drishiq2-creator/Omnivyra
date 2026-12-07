-- ============================================================================
-- 20270316000080  salesnav_account_invitations_and_usage_grants  (SN B2; LOCAL ONLY. Version assigned by the Control
--                 Tower (scripts/migrations/version-reservations.json); pushing and applying need SEPARATE owner approval)
--
-- Design: C:/tmp/release-prep/SN-B2-STORAGE-DESIGN-NOTE-20261208.md (APPROVED by the CT). EXPAND ONLY: two new tables
-- and one new function. No existing table, column, constraint, policy, grant or function is changed.
--
--   salesnav_account_invitations   a Company Admin invites the OWNER of a Sales Navigator account (an active member of
--                                  the company) to connect it, for one or both transports. The member id is unknown
--                                  until the owner signs in, so the invitation cannot be a 073 binding row. One OPEN
--                                  invitation per (company, invitee) (partial unique). An open invitation that has
--                                  expired still holds that slot: the writer REVOKES it before inviting again.
--   salesnav_account_usage_grants  a Company Admin lets an ordinary user run extractions on an account the company
--                                  owns (composite FK to 073 salesnav_member_owner, ON DELETE CASCADE). USABLE only when
--                                  the account owner has consented (owner_user_id + owner_consented_at, both or
--                                  neither) and it is not revoked. One unrevoked grant per (company, account, grantee).
--   redeem_salesnav_account_invitation(p_invitation_id, p_user_id, p_organization_id, p_member_id, p_transport)
--                                  the ONLY way an invitation becomes a binding. In ONE transaction: a CAS on the open,
--                                  unexpired invitation of THAT invitee in THAT company for an invited transport; then
--                                  the 073 owner claim (or a check that the same company owns the member) and the 073
--                                  binding for (company, invitee, transport). It mirrors store.ts bindSalesNavMember:
--                                  a member owned by another company is refused; one member per (company, user,
--                                  transport): a DIFFERENT member already bound is refused (account_binding_conflict),
--                                  the SAME member is a no-op. Any refusal after the CAS rolls the whole attempt back
--                                  (sub-transaction), so nothing is written. It returns a stable text code, never an
--                                  exception, for every refusal:
--                                    redeemed | invalid_arguments | invitation_not_found (no such invitation for this
--                                    company AND invitee: a wrong user learns nothing) | invitation_redeemed |
--                                    invitation_revoked | invitation_expired | transport_not_invited |
--                                    invitation_not_open (changed concurrently) | member_owned_by_another_company |
--                                    account_binding_conflict | store_conflict (the owner row vanished concurrently;
--                                    nothing written, safe to retry).
--                                  SECURITY INVOKER (called by service_role, which holds every privilege it needs:
--                                  invitations SELECT/UPDATE here; 073 owner SELECT/INSERT/UPDATE - UPDATE because the
--                                  owner row is locked FOR KEY SHARE - and bindings SELECT/INSERT, checked by the
--                                  preflight). search_path pinned anyway (pg_catalog, public, pg_temp).
--
-- Checked by the WRITERS (service_role code), not here: the inviter / granter is an active Company Admin of the
-- company; the invitee is an active member at create AND at redeem; the grantee is an active member; audit entries go
-- to the existing audit path (as 060). No triggers.
--
-- Grants (REVOKE ALL first from PUBLIC, anon, authenticated, authenticator AND service_role - the hosted default ACL
-- grants ALL on new tables and EXECUTE on new functions - then exactly):
--   salesnav_account_invitations   service_role SELECT, INSERT, UPDATE  (create; redeem CAS + revoke; no DELETE: history)
--   salesnav_account_usage_grants  service_role SELECT, INSERT, UPDATE  (grant; consent + revoke; no DELETE: history)
--   redeem_salesnav_account_invitation  EXECUTE service_role only
-- RLS on (not forced), no policies (service_role bypasses RLS; anon / authenticated have nothing).
-- Postconditions below RAISE on any mismatch, both directions. Rollback: rollbacks/
-- salesnav_account_invitations_and_usage_grants_rollback.sql.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- PREFLIGHT ---------------------------------------------------------------------------------------------------------
DO $preflight$
DECLARE r text; v_rel text;
BEGIN
  -- nothing of 080 may exist (a same-named relation of any kind, or any function of that name)
  FOREACH v_rel IN ARRAY ARRAY['public.salesnav_account_invitations', 'public.salesnav_account_usage_grants',
                               'public.snai_one_open_per_invitee', 'public.snag_one_active_per_grantee'] LOOP
    IF to_regclass(v_rel) IS NOT NULL THEN
      RAISE EXCEPTION 'SNIG preflight: % already exists - refusing to re-apply 20270316000080', v_rel;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = 'redeem_salesnav_account_invitation') THEN
    RAISE EXCEPTION 'SNIG preflight: a function public.redeem_salesnav_account_invitation already exists - refusing to re-apply 20270316000080';
  END IF;

  -- prerequisites: companies, and 073's owner + bindings tables with the keys the FK and the RPC rely on
  IF to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'SNIG preflight: public.companies missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.companies'::regclass AND c.contype = 'p'
                  AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = 'public.companies'::regclass
                                         AND a.attname = 'id' AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype)]) THEN
    RAISE EXCEPTION 'SNIG preflight: public.companies has no uuid primary key (id)';
  END IF;
  IF to_regclass('public.salesnav_member_owner') IS NULL OR to_regclass('public.salesnav_member_bindings') IS NULL THEN
    RAISE EXCEPTION 'SNIG preflight: 20270217000073 (salesnav_member_owner / salesnav_member_bindings) is not applied';
  END IF;
  PERFORM set_config('search_path', 'pg_catalog', true);   -- pg_get_constraintdef qualifies nothing it need not
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_owner'::regclass
                  AND c.contype = 'p' AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (member_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_owner'::regclass
                  AND c.contype = 'u' AND c.conname = 'salesnav_member_owner_member_org_key'
                  AND pg_get_constraintdef(c.oid) = 'UNIQUE (member_id, organization_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_bindings'::regclass
                  AND c.contype = 'p' AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (organization_id, user_id, transport)') THEN
    RAISE EXCEPTION 'SNIG preflight: 073 keys missing (owner PRIMARY KEY (member_id) + UNIQUE (member_id, organization_id); bindings PRIMARY KEY (organization_id, user_id, transport))';
  END IF;
  IF (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attname)
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_member_owner'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('member_id', 'organization_id')) IS DISTINCT FROM 'member_id:text,organization_id:uuid'
     OR (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attname)
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_member_bindings'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('organization_id', 'user_id', 'transport', 'member_id'))
        IS DISTINCT FROM 'member_id:text,organization_id:uuid,transport:text,user_id:uuid' THEN
    RAISE EXCEPTION 'SNIG preflight: 073 owner / bindings columns are not as expected';
  END IF;
  IF to_regprocedure('pg_catalog.gen_random_uuid()') IS NULL THEN
    RAISE EXCEPTION 'SNIG preflight: gen_random_uuid() is missing';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'authenticator', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      RAISE EXCEPTION 'SNIG preflight: role % is missing', r;
    END IF;
  END LOOP;
  -- the INVOKER RPC runs as service_role: it must already hold what it uses on the 073 tables
  IF NOT (has_table_privilege('service_role', 'public.salesnav_member_owner', 'SELECT')
          AND has_table_privilege('service_role', 'public.salesnav_member_owner', 'INSERT')
          AND has_table_privilege('service_role', 'public.salesnav_member_owner', 'UPDATE')
          AND has_table_privilege('service_role', 'public.salesnav_member_bindings', 'SELECT')
          AND has_table_privilege('service_role', 'public.salesnav_member_bindings', 'INSERT')) THEN
    RAISE EXCEPTION 'SNIG preflight: service_role lacks SELECT/INSERT/UPDATE on salesnav_member_owner or SELECT/INSERT on salesnav_member_bindings (073 grants)';
  END IF;
END
$preflight$;

-- 1. invitations ----------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.salesnav_account_invitations (
  id                  uuid        NOT NULL DEFAULT gen_random_uuid()
    CONSTRAINT salesnav_account_invitations_pkey PRIMARY KEY,
  organization_id     uuid        NOT NULL
    CONSTRAINT snai_org_fkey REFERENCES public.companies (id) ON DELETE CASCADE,
  -- the account OWNER (an active member of the company; checked by the writer at create and at redeem)
  invitee_user_id     uuid        NOT NULL,
  -- a Company Admin (checked by the writer); may be the invitee
  invited_by          uuid        NOT NULL,
  -- a non-empty set of distinct transports from {extension, rpa}
  transports          text[]      NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  redeemed_at         timestamptz,
  redeemed_member_id  text,
  redeemed_transport  text,
  revoked_at          timestamptz,
  revoked_by          uuid,
  CONSTRAINT snai_transports_chk CHECK (transports = ARRAY['extension']::text[] OR transports = ARRAY['rpa']::text[]
                                        OR transports = ARRAY['extension', 'rpa']::text[]
                                        OR transports = ARRAY['rpa', 'extension']::text[]),
  -- at most 7 days; '168 hours' (not '7 days') so the bound never depends on the session TimeZone / DST
  CONSTRAINT snai_expiry_chk CHECK (expires_at > created_at AND expires_at <= created_at + interval '168 hours'),
  CONSTRAINT snai_redeemed_together_chk CHECK ((redeemed_at IS NULL) = (redeemed_member_id IS NULL)
                                               AND (redeemed_at IS NULL) = (redeemed_transport IS NULL)),
  CONSTRAINT snai_redeemed_member_chk CHECK (redeemed_member_id IS NULL OR redeemed_member_id ~ '^ACoAA[A-Za-z0-9_-]{10,80}$'),
  CONSTRAINT snai_redeemed_transport_chk CHECK (redeemed_transport IS NULL OR redeemed_transport = ANY (transports)),
  CONSTRAINT snai_revoked_together_chk CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT snai_redeemed_or_revoked_chk CHECK (redeemed_at IS NULL OR revoked_at IS NULL)
);
-- one OPEN invitation per (company, invitee)
CREATE UNIQUE INDEX IF NOT EXISTS snai_one_open_per_invitee
  ON public.salesnav_account_invitations (organization_id, invitee_user_id)
  WHERE redeemed_at IS NULL AND revoked_at IS NULL;

-- 2. usage grants ---------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.salesnav_account_usage_grants (
  id                  uuid        NOT NULL DEFAULT gen_random_uuid()
    CONSTRAINT salesnav_account_usage_grants_pkey PRIMARY KEY,
  organization_id     uuid        NOT NULL,
  member_id           text        NOT NULL,
  -- an ordinary user of the company allowed to run extractions on the account (checked by the writer)
  grantee_user_id     uuid        NOT NULL,
  -- a Company Admin (checked by the writer)
  granted_by          uuid        NOT NULL,
  granted_at          timestamptz NOT NULL DEFAULT now(),
  -- the account owner's consent; a grant is USABLE only when both are set and it is not revoked
  owner_user_id       uuid,
  owner_consented_at  timestamptz,
  revoked_at          timestamptz,
  revoked_by          uuid,
  revoke_reason       text,
  CONSTRAINT snag_member_owner_fkey FOREIGN KEY (member_id, organization_id)
    REFERENCES public.salesnav_member_owner (member_id, organization_id) ON DELETE CASCADE,
  CONSTRAINT snag_consent_together_chk CHECK ((owner_user_id IS NULL) = (owner_consented_at IS NULL)),
  CONSTRAINT snag_revoked_together_chk CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT snag_revoke_reason_chk CHECK (revoke_reason IS NULL
                                           OR (revoked_at IS NOT NULL AND length(revoke_reason) BETWEEN 1 AND 500))
);
-- one unrevoked grant per (company, account, grantee)
CREATE UNIQUE INDEX IF NOT EXISTS snag_one_active_per_grantee
  ON public.salesnav_account_usage_grants (organization_id, member_id, grantee_user_id)
  WHERE revoked_at IS NULL;

-- 3. the redeem RPC -------------------------------------------------------------------------------------------------
CREATE FUNCTION public.redeem_salesnav_account_invitation(
  p_invitation_id uuid, p_user_id uuid, p_organization_id uuid, p_member_id text, p_transport text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_inv record; v_owner uuid; v_bound text; v_refusal text := NULL;
BEGIN
  IF p_invitation_id IS NULL OR p_user_id IS NULL OR p_organization_id IS NULL
     OR p_member_id IS NULL OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$'
     OR p_transport IS NULL OR p_transport NOT IN ('extension', 'rpa') THEN
    RETURN 'invalid_arguments';
  END IF;

  BEGIN   -- sub-transaction: any refusal below undoes the CAS and the owner claim
    -- CAS: only the open, unexpired invitation of THIS invitee in THIS company, for an invited transport
    UPDATE public.salesnav_account_invitations i
       SET redeemed_at = now(), redeemed_member_id = p_member_id, redeemed_transport = p_transport
     WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id AND i.invitee_user_id = p_user_id
       AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
       AND p_transport = ANY (i.transports);
    IF NOT FOUND THEN
      -- nothing was written; say why (only to the invitee of that company: anyone else gets invitation_not_found)
      SELECT i.redeemed_at, i.revoked_at, i.expires_at, i.transports INTO v_inv
        FROM public.salesnav_account_invitations i
       WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id AND i.invitee_user_id = p_user_id;
      IF NOT FOUND THEN RETURN 'invitation_not_found'; END IF;
      RETURN CASE WHEN v_inv.redeemed_at IS NOT NULL THEN 'invitation_redeemed'
                  WHEN v_inv.revoked_at IS NOT NULL THEN 'invitation_revoked'
                  WHEN v_inv.expires_at <= now() THEN 'invitation_expired'
                  WHEN NOT (p_transport = ANY (v_inv.transports)) THEN 'transport_not_invited'
                  ELSE 'invitation_not_open' END;
    END IF;

    -- the owner claim (073: ONE company per member), or the proof that THIS company already owns it. The row is
    -- locked FOR KEY SHARE so a concurrent give-back (store.ts deletes a claim it lost) cannot remove it under us.
    INSERT INTO public.salesnav_member_owner (member_id, organization_id)
    VALUES (p_member_id, p_organization_id)
    ON CONFLICT (member_id) DO NOTHING;
    SELECT o.organization_id INTO v_owner
      FROM public.salesnav_member_owner o WHERE o.member_id = p_member_id
       FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'store_conflict';
    END IF;
    IF v_owner <> p_organization_id THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'member_owned_by_another_company';
    END IF;

    -- the binding: one member per (company, user, transport); the same member again is a no-op
    SELECT b.member_id INTO v_bound
      FROM public.salesnav_member_bindings b
     WHERE b.organization_id = p_organization_id AND b.user_id = p_user_id AND b.transport = p_transport;
    IF FOUND THEN
      IF v_bound <> p_member_id THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'account_binding_conflict';
      END IF;
    ELSE
      INSERT INTO public.salesnav_member_bindings (organization_id, user_id, transport, member_id)
      VALUES (p_organization_id, p_user_id, p_transport, p_member_id);
    END IF;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM IN ('store_conflict', 'member_owned_by_another_company', 'account_binding_conflict') THEN
        v_refusal := SQLERRM;
      ELSE
        RAISE;
      END IF;
    WHEN unique_violation THEN
      -- a concurrent bind for the same (company, user, transport) won
      v_refusal := 'account_binding_conflict';
  END;

  IF v_refusal IS NOT NULL THEN
    RETURN v_refusal;
  END IF;
  RETURN 'redeemed';
END
$fn$;

-- RLS + grants ------------------------------------------------------------------------------------------------------
ALTER TABLE public.salesnav_account_invitations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_account_usage_grants ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.salesnav_account_invitations  FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON TABLE public.salesnav_account_usage_grants FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_account_invitations  TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_account_usage_grants TO service_role;

REVOKE ALL ON FUNCTION public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text) TO service_role;

-- POSTCONDITIONS (each RAISEs; both directions) ---------------------------------------------------------------------
DO $verify$
DECLARE
  t text; r text; p text; v_owner text; v_got text; v_want text; v_extra text; v_missing text;
  v_privs text[]; v_fn oid; v_n integer;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);   -- deparsed text is schema-qualified where it must be

  -- 1. exact column sets (name:type:not-null:has-default, in order)
  SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.atthasdef::text, ', ' ORDER BY a.attnum)
    INTO v_got FROM pg_attribute a
   WHERE a.attrelid = 'public.salesnav_account_invitations'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  v_want := 'id:uuid:true:true, organization_id:uuid:true:false, invitee_user_id:uuid:true:false, invited_by:uuid:true:false, '
         || 'transports:text[]:true:false, created_at:timestamp with time zone:true:true, expires_at:timestamp with time zone:true:false, '
         || 'redeemed_at:timestamp with time zone:false:false, redeemed_member_id:text:false:false, redeemed_transport:text:false:false, '
         || 'revoked_at:timestamp with time zone:false:false, revoked_by:uuid:false:false';
  IF v_got IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations columns are %', v_got;
  END IF;
  SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.atthasdef::text, ', ' ORDER BY a.attnum)
    INTO v_got FROM pg_attribute a
   WHERE a.attrelid = 'public.salesnav_account_usage_grants'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  v_want := 'id:uuid:true:true, organization_id:uuid:true:false, member_id:text:true:false, grantee_user_id:uuid:true:false, '
         || 'granted_by:uuid:true:false, granted_at:timestamp with time zone:true:true, owner_user_id:uuid:false:false, '
         || 'owner_consented_at:timestamp with time zone:false:false, revoked_at:timestamp with time zone:false:false, '
         || 'revoked_by:uuid:false:false, revoke_reason:text:false:false';
  IF v_got IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants columns are %', v_got;
  END IF;

  -- 2. primary keys and CHECK constraints: exact names, count, validated
  IF (SELECT string_agg(c.conname || '=' || pg_get_constraintdef(c.oid), ' ; ' ORDER BY c.conname) FROM pg_constraint c
       WHERE c.conrelid IN ('public.salesnav_account_invitations'::regclass, 'public.salesnav_account_usage_grants'::regclass)
         AND c.contype = 'p')
     IS DISTINCT FROM 'salesnav_account_invitations_pkey=PRIMARY KEY (id) ; salesnav_account_usage_grants_pkey=PRIMARY KEY (id)' THEN
    RAISE EXCEPTION 'SNIG postcondition: primary keys are not exactly (id) on both tables';
  END IF;
  SELECT string_agg(c.conname, ',' ORDER BY c.conname), count(*) INTO v_got, v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'c' AND c.convalidated;
  IF v_n <> 7 OR v_got IS DISTINCT FROM 'snai_expiry_chk,snai_redeemed_member_chk,snai_redeemed_or_revoked_chk,snai_redeemed_together_chk,'
                                     || 'snai_redeemed_transport_chk,snai_revoked_together_chk,snai_transports_chk'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'c') <> 7 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations CHECKs are % (% validated), expected the 7 snai_*_chk', v_got, v_n;
  END IF;
  SELECT string_agg(c.conname, ',' ORDER BY c.conname), count(*) INTO v_got, v_n FROM pg_constraint c
   WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'c' AND c.convalidated;
  IF v_n <> 3 OR v_got IS DISTINCT FROM 'snag_consent_together_chk,snag_revoke_reason_chk,snag_revoked_together_chk'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'c') <> 3 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants CHECKs are % (% validated), expected the 3 snag_*_chk', v_got, v_n;
  END IF;
  -- no other constraint kinds (unique / exclusion / trigger constraints) on either table
  IF EXISTS (SELECT 1 FROM pg_constraint c
              WHERE c.conrelid IN ('public.salesnav_account_invitations'::regclass, 'public.salesnav_account_usage_grants'::regclass)
                AND c.contype NOT IN ('p', 'c', 'f')) THEN
    RAISE EXCEPTION 'SNIG postcondition: an unexpected constraint kind exists on an 080 table';
  END IF;

  -- 3. indexes: exactly the primary key + the one partial unique index per table, by md5(pg_get_indexdef):
  --   CREATE UNIQUE INDEX snai_one_open_per_invitee ON public.salesnav_account_invitations USING btree (organization_id, invitee_user_id) WHERE ((redeemed_at IS NULL) AND (revoked_at IS NULL))
  --     md5 1612a5b2194694d854cb09f03ac09119
  --   CREATE UNIQUE INDEX snag_one_active_per_grantee ON public.salesnav_account_usage_grants USING btree (organization_id, member_id, grantee_user_id) WHERE (revoked_at IS NULL)
  --     md5 4bee3ea0215bfe8c24582e28dc8b99b9
  SELECT string_agg(r2.relname || ':' || x.indisunique::text || ':' || x.indisvalid::text || ':' || md5(pg_get_indexdef(x.indexrelid)), ' ; ' ORDER BY r2.relname)
    INTO v_got FROM pg_index x JOIN pg_class r2 ON r2.oid = x.indexrelid
   WHERE x.indrelid = 'public.salesnav_account_invitations'::regclass AND NOT x.indisprimary;
  IF v_got IS DISTINCT FROM 'snai_one_open_per_invitee:true:true:1612a5b2194694d854cb09f03ac09119' THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations indexes are %', v_got;
  END IF;
  SELECT string_agg(r2.relname || ':' || x.indisunique::text || ':' || x.indisvalid::text || ':' || md5(pg_get_indexdef(x.indexrelid)), ' ; ' ORDER BY r2.relname)
    INTO v_got FROM pg_index x JOIN pg_class r2 ON r2.oid = x.indexrelid
   WHERE x.indrelid = 'public.salesnav_account_usage_grants'::regclass AND NOT x.indisprimary;
  IF v_got IS DISTINCT FROM 'snag_one_active_per_grantee:true:true:4bee3ea0215bfe8c24582e28dc8b99b9' THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants indexes are %', v_got;
  END IF;

  -- 4. foreign keys: exactly one per table, validated, ON DELETE CASCADE (confdeltype c), exact target and text
  IF (SELECT string_agg(c.conname || ':' || c.convalidated::text || ':' || c.confdeltype::text || ':' || pg_get_constraintdef(c.oid), ' ; ' ORDER BY c.conname)
        FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.companies'::regclass)
     IS DISTINCT FROM 'snai_org_fkey:true:c:FOREIGN KEY (organization_id) REFERENCES public.companies(id) ON DELETE CASCADE'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations FK must be exactly snai_org_fkey -> public.companies(id) ON DELETE CASCADE';
  END IF;
  IF (SELECT string_agg(c.conname || ':' || c.convalidated::text || ':' || c.confdeltype::text || ':' || pg_get_constraintdef(c.oid), ' ; ' ORDER BY c.conname)
        FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.salesnav_member_owner'::regclass)
     IS DISTINCT FROM 'snag_member_owner_fkey:true:c:FOREIGN KEY (member_id, organization_id) REFERENCES public.salesnav_member_owner(member_id, organization_id) ON DELETE CASCADE'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants FK must be exactly snag_member_owner_fkey -> public.salesnav_member_owner(member_id, organization_id) ON DELETE CASCADE';
  END IF;

  -- 5..8 per table: RLS, policies, table ACL (both ways), column ACLs, triggers
  v_privs := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  IF current_setting('server_version_num')::int >= 170000 THEN
    v_privs := array_append(v_privs, 'MAINTAIN');
  END IF;
  FOREACH t IN ARRAY ARRAY['public.salesnav_account_invitations', 'public.salesnav_account_usage_grants'] LOOP
    IF NOT (SELECT c.relrowsecurity AND NOT c.relforcerowsecurity FROM pg_class c WHERE c.oid = t::regclass) THEN
      RAISE EXCEPTION 'SNIG postcondition: % row level security must be enabled and not forced', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy pl WHERE pl.polrelid = t::regclass) THEN
      RAISE EXCEPTION 'SNIG postcondition: % must have no RLS policy', t;
    END IF;

    -- relacl, as a set: apart from the owner exactly service_role SELECT, INSERT, UPDATE (no grant option)
    WITH acl AS (
      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
        FROM pg_class c, aclexplode(c.relacl) a
       WHERE c.oid = t::regclass AND a.grantee <> c.relowner
    ), want(grantee, privilege_type, is_grantable) AS (
      VALUES ('service_role', 'SELECT', false), ('service_role', 'INSERT', false), ('service_role', 'UPDATE', false)
    )
    SELECT (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
           (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
      INTO v_extra, v_missing;
    IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: unexpected grants on %: %', t, v_extra; END IF;
    IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: missing grants on %: %', t, v_missing; END IF;
    -- relacl, as text: {[owner=.../owner,]service_role=arw/owner[,owner=.../owner]} and nothing else
    SELECT o.rolname INTO v_owner FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = t::regclass;
    IF NOT coalesce((SELECT c.relacl::text ~ ('^[{](' || v_owner || '=[a-zA-Z*]*/' || v_owner || ',)?service_role=arw/' || v_owner
                                              || '(,' || v_owner || '=[a-zA-Z*]*/' || v_owner || ')?[}]$')
                       FROM pg_class c WHERE c.oid = t::regclass), false) THEN
      RAISE EXCEPTION 'SNIG postcondition: relacl of % is %', t, (SELECT c.relacl::text FROM pg_class c WHERE c.oid = t::regclass);
    END IF;
    FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
      FOREACH p IN ARRAY v_privs LOOP
        IF has_table_privilege(r, t, p) THEN
          RAISE EXCEPTION 'SNIG postcondition: % has % on %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF NOT has_table_privilege('service_role', t, p) THEN
        RAISE EXCEPTION 'SNIG postcondition: service_role lacks % on %', p, t;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('service_role', t, p) THEN
        RAISE EXCEPTION 'SNIG postcondition: service_role has % on % (only SELECT, INSERT, UPDATE)', p, t;
      END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
                AND a.attacl IS NOT NULL) THEN
      RAISE EXCEPTION 'SNIG postcondition: % has a column-level grant', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = t::regclass AND NOT g.tgisinternal) THEN
      RAISE EXCEPTION 'SNIG postcondition: % has a user trigger', t;
    END IF;
  END LOOP;

  -- 9. the function: exactly one of that name; INVOKER; pinned search_path; EXECUTE service_role only
  IF (SELECT count(*) FROM pg_proc p2 JOIN pg_namespace n ON n.oid = p2.pronamespace
       WHERE n.nspname = 'public' AND p2.proname = 'redeem_salesnav_account_invitation') <> 1 THEN
    RAISE EXCEPTION 'SNIG postcondition: expected exactly one public.redeem_salesnav_account_invitation';
  END IF;
  v_fn := to_regprocedure('public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)');
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'SNIG postcondition: redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text) is missing';
  END IF;
  IF (SELECT p2.prosecdef FROM pg_proc p2 WHERE p2.oid = v_fn) THEN
    RAISE EXCEPTION 'SNIG postcondition: redeem_salesnav_account_invitation must be SECURITY INVOKER';
  END IF;
  IF (SELECT p2.proconfig FROM pg_proc p2 WHERE p2.oid = v_fn) IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
    RAISE EXCEPTION 'SNIG postcondition: redeem_salesnav_account_invitation proconfig is %', (SELECT p2.proconfig::text FROM pg_proc p2 WHERE p2.oid = v_fn);
  END IF;
  IF (SELECT p2.prorettype <> 'text'::regtype OR p2.provolatile <> 'v' OR p2.proretset FROM pg_proc p2 WHERE p2.oid = v_fn) THEN
    RAISE EXCEPTION 'SNIG postcondition: redeem_salesnav_account_invitation must return one text and be VOLATILE';
  END IF;
  WITH acl AS (
    SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
      FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
     WHERE p2.oid = v_fn AND a.grantee <> p2.proowner
  ), want(grantee, privilege_type, is_grantable) AS (
    VALUES ('service_role', 'EXECUTE', false)
  )
  SELECT (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
         (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
    INTO v_extra, v_missing;
  IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: unexpected EXECUTE grants: %', v_extra; END IF;
  IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: missing EXECUTE grants: %', v_missing; END IF;
  SELECT o.rolname INTO v_owner FROM pg_proc p2 JOIN pg_roles o ON o.oid = p2.proowner WHERE p2.oid = v_fn;
  IF NOT coalesce((SELECT p2.proacl::text ~ ('^[{](' || v_owner || '=X/' || v_owner || ',)?service_role=X/' || v_owner
                                             || '(,' || v_owner || '=X/' || v_owner || ')?[}]$')
                     FROM pg_proc p2 WHERE p2.oid = v_fn), false) THEN
    RAISE EXCEPTION 'SNIG postcondition: proacl is %', (SELECT coalesce(p2.proacl::text, 'NULL (default: PUBLIC EXECUTE)') FROM pg_proc p2 WHERE p2.oid = v_fn);
  END IF;
  FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
    IF has_function_privilege(r, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'SNIG postcondition: % can EXECUTE redeem_salesnav_account_invitation', r;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'SNIG postcondition: service_role cannot EXECUTE redeem_salesnav_account_invitation';
  END IF;
END
$verify$;

COMMIT;
