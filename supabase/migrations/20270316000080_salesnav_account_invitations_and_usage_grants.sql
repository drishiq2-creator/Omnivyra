-- ============================================================================
-- 20270316000080  salesnav_account_invitations_and_usage_grants  (SN B2; LOCAL ONLY. Version assigned by the Control
--                 Tower (scripts/migrations/version-reservations.json); pushing and applying need SEPARATE owner approval)
--
-- Design: C:/tmp/release-prep/SN-B2-STORAGE-DESIGN-NOTE-20261208.md (APPROVED by the CT; reworked for G findings
-- NB-1/2/4/5/6/7 + CT additions 2026-12-08 + G re-check e762c0c08 NB-1/2/4/6). EXPAND ONLY: two new tables and seven
-- new functions. No existing table, column, constraint, policy, grant or function is changed.
--
--   salesnav_account_invitations   a Company Admin invites the OWNER of a Sales Navigator account (an active member of
--                                  the company) to connect it, for ONE transport per row (extension | rpa); an
--                                  extension + rpa invitation is two rows. The member id is unknown until the owner
--                                  signs in, so the invitation cannot be a 073 binding row. One OPEN invitation per
--                                  (company, invitee, transport) (partial unique). An open invitation that has expired
--                                  still holds that slot: the writer REVOKES it (reason 'expired' or 'superseded')
--                                  before inviting again.
--                                  HISTORY + RPC-ONLY WRITES, exactly like the grants: service_role holds SELECT ONLY
--                                  (no INSERT, no UPDATE of any column, no DELETE), so nothing can un-revoke,
--                                  un-redeem, extend or back-date an invitation. The three writers are DEFINER RPCs:
--     create_salesnav_account_invitation(p_organization_id, p_invitee_user_id, p_invited_by, p_transport, p_expires_at)
--                                  RETURNS (code text, invitation_id uuid). created_at is ALWAYS the column default
--                                  (now()): no caller can supply it (G NB-2 closed in the database, not only by the
--                                  caller pin). code: created (with the id) | invalid_arguments (NULL argument or a
--                                  transport outside {extension, rpa}) | expiry_out_of_range (p_expires_at not in
--                                  (now(), now() + 168 hours]) | company_not_found (no companies row; checked when the
--                                  companies row is locked) | inviter_not_company_admin (p_invited_by is not an
--                                  ACTIVE Company Admin of p_organization_id) | invitee_not_member (p_invitee_user_id
--                                  is not an ACTIVE member of it) | invitation_exists (an OPEN
--                                  invitation for (company, invitee, transport) already holds the slot: revoke it
--                                  first), checked in that order. invitation_id is NULL for every refusal.
--                                  WHY RPC-ONLY (not service_role INSERT): it matches the grants (create went RPC-only),
--                                  makes created_at unforgeable, and leaves service_role no write path at all.
--     revoke_salesnav_account_invitation(p_organization_id, p_invitation_id, p_actor, p_reason) RETURNS integer
--                                  ONE UPDATE: revoked_at = now(), revoked_by = p_actor, revoke_reason = p_reason WHERE
--                                  id = p_invitation_id AND organization_id = p_organization_id AND revoked_at IS NULL
--                                  AND redeemed_at IS NULL. Returns rows revoked (0 for another company's id, a
--                                  redeemed or an already-revoked invitation). Reason from the closed set
--                                  {admin_revoked, invitee_removed, superseded, expired} (the table carries it in
--                                  revoke_reason, with a closed CHECK and all-or-none with revoked_at / revoked_by);
--                                  a bad reason (NULL included) or a NULL argument RAISEs 22023, as the grants revoke.
--     redeem_salesnav_account_invitation (below)  the only other writer (the redeem CAS), SECURITY DEFINER for the
--                                  same reason.
--   salesnav_account_usage_grants  a Company Admin lets an ordinary user run extractions on an account the company
--                                  owns. HISTORY: a grant row is never deleted (no DELETE privilege) and does NOT hang
--                                  off the 073 owner row (FK to companies only, snag_org_fkey), so a give-back / unlink
--                                  of the owner row never deletes grant rows. One unrevoked grant per (company,
--                                  account, grantee).
--                                  WRITES go ONLY through three RPCs: service_role holds SELECT ONLY on this table (no
--                                  INSERT, no UPDATE of any column, no DELETE), so a revoke can never be undone
--                                  (un-revoke is impossible: nothing can clear revoked_at):
--     create_salesnav_usage_grant(p_organization_id, p_member_id, p_grantee_user_id, p_granted_by)
--                                  locks the 073 owner row FOR KEY SHARE and refuses unless THIS company owns the
--                                  member; returns created | invalid_arguments | granter_not_company_admin
--                                  (p_granted_by is not an ACTIVE Company Admin of the company) | grantee_not_member
--                                  (p_grantee_user_id is not an ACTIVE member) | member_not_owned (no owner row, or
--                                  another company's: never says which) | grant_exists (an unrevoked grant for that
--                                  (company, account, grantee) already exists), checked in that order.
--     consent_salesnav_usage_grant(p_grant_id, p_organization_id, p_owner_user_id)
--                                  sets owner_user_id + owner_consented_at only when the grant is in that company,
--                                  unrevoked, not yet consented, AND p_owner_user_id currently holds a 073 binding of
--                                  that member in that company (owner row and binding row locked FOR KEY SHARE first);
--                                  returns consented | invalid_arguments | owner_not_member (p_owner_user_id is not
--                                  an ACTIVE member of the company; checked FIRST, it takes the membership lock) |
--                                  grant_not_found | grant_revoked | already_consented | not_the_account_owner (no
--                                  current binding), checked in that order.
--                                  CONSENT = granted by a user who is CURRENTLY bound to the member (checked here, and
--                                  re-checked live by usable()); IDENTITY is carried by the caller pin: p_owner_user_id
--                                  must be the server-derived actor (the signed-in user), never request input
--                                  (backend/tests/unit/salesnavRedeemCallerPopulation.test.ts).
--                                  UX (nothing in SQL): grant_exists and already_consented are dead ends; the admin UI
--                                  must explain them ("revoke the existing grant first").
--     revoke_salesnav_usage_grants(p_organization_id, p_member_id, p_owner_user_id, p_grant_id, p_actor, p_reason)
--                                  RETURNS integer = the number of grants revoked by THIS call. One UPDATE (no read-
--                                  then-write) sets revoked_at = now(), revoked_by = p_actor, revoke_reason = p_reason
--                                  ONLY on rows WHERE revoked_at IS NULL AND organization_id = p_organization_id AND
--                                  member_id = p_member_id, narrowed by the optional filters:
--                                    p_grant_id given       -> also id = p_grant_id (a grant id of ANOTHER company,
--                                                              or of another member, revokes 0 rows);
--                                    p_owner_user_id given  -> also owner_user_id = p_owner_user_id;
--                                    BOTH NULL              -> ALL unrevoked grants of that member in p_organization_id.
--                                  An already-revoked grant is never touched again (0, its revoke record unchanged).
--                                  REFUSALS RAISE (SQLSTATE 22023, nothing written): NULL p_organization_id /
--                                  p_member_id / p_actor -> 'invalid_arguments'; p_reason not in the closed set
--                                  {owner_unlinked, admin_revoked, grantee_removed, owner_revoked} (NULL included) ->
--                                  'revoke_reason_not_allowed'. A raise, not -1, so a caller can never mistake a
--                                  refusal for a count.
--                                  All three (and the three invitation writers) are SECURITY DEFINER, owned by the
--                                  applying role (postgres, which owns the 073 tables and these tables), with
--                                  search_path = '' and every name schema-qualified.
--                                  WHY DEFINER: an INVOKER function writes with the caller's privileges, so it would
--                                  need table INSERT / UPDATE for service_role, and then any service_role code path
--                                  could write a grant for an account the company does not own, a consent by a user
--                                  who holds no binding, or clear a revoke. DEFINER keeps the rule in the database:
--                                  service_role can only EXECUTE these functions (anon / authenticated / authenticator
--                                  cannot, although the hosted default ACL grants EXECUTE on new postgres-owned
--                                  functions to authenticated and service_role: every function is REVOKEd from all of
--                                  them first), every argument is validated. LEAST PRIVILEGE (what each one touches):
--                                    create_   reads user_company_roles and salesnav_member_owner (FOR KEY SHARE);
--                                              inserts usage grants.
--                                    consent_  reads usage grants (FOR UPDATE), user_company_roles,
--                                              salesnav_member_owner and salesnav_member_bindings (FOR KEY SHARE);
--                                              updates usage grants.
--                                    revoke_   updates usage grants only (no other table).
--                                    create_salesnav_account_invitation   reads user_company_roles; inserts invitations.
--                                    revoke_salesnav_account_invitation   updates invitations only.
--                                    redeem_   reads user_company_roles; updates invitations (the CAS); inserts /
--                                              reads salesnav_member_owner (FOR KEY SHARE); reads / inserts
--                                              salesnav_member_bindings.
--                                  Proven by the postconditions (prosecdef, proconfig, proowner, proacl) and the replay.
--   salesnav_usage_grant_usable(p_organization_id, p_member_id, p_grantee_user_id) RETURNS boolean
--                                  THE USABILITY RULE (it lives here and nowhere else): TRUE only when a grant row for
--                                  (company, member, grantee) is unrevoked AND consented (owner_user_id +
--                                  owner_consented_at) AND the CONSENTING user (grant.owner_user_id) still holds a 073
--                                  binding of that member in that company (any transport). 073 lets two users of one
--                                  company bind the same member: only the consenting user's binding counts. NULL
--                                  arguments -> false. STABLE, SECURITY INVOKER (service_role reads grants + bindings).
--                                  EVERY B3 / D reader (run account selection, the operational account picker) MUST
--                                  call this function and must not re-derive the rule from the columns.
--   redeem_salesnav_account_invitation(p_invitation_id, p_user_id, p_organization_id, p_member_id, p_transport)
--                                  the ONLY way an invitation becomes a binding. In ONE transaction: a CAS on the open,
--                                  unexpired, already-created (created_at <= now()) invitation of THAT invitee in THAT
--                                  company for THAT transport; then the 073 owner claim (or a check that the same
--                                  company owns the member) and the 073 binding for (company, invitee, transport). It
--                                  mirrors store.ts bindSalesNavMember: a member owned by another company is refused;
--                                  one member per (company, user, transport): a DIFFERENT member already bound is
--                                  refused (account_binding_conflict), the SAME member is a no-op. Any refusal after
--                                  the CAS rolls the whole attempt back (sub-transaction), so nothing is written. It
--                                  returns a stable text code, never an exception, for every refusal:
--                                    redeemed | invalid_arguments | invitee_not_member (p_user_id is no longer an
--                                    ACTIVE member of p_organization_id: checked BEFORE the CAS, nothing written - a
--                                    user of another company cannot redeem this company's invitation) |
--                                    invitation_not_found (no such invitation for this
--                                    company AND invitee: a wrong user learns nothing) | invitation_redeemed |
--                                    invitation_revoked | invitation_expired | transport_not_invited (the invitation
--                                    exists for this invitee but for the other transport) | invitation_not_open
--                                    (changed concurrently, OR created_at is in the future: a writer-supplied future
--                                    created_at must not extend the 168-hour window the expiry CHECK anchors to it) |
--                                    member_owned_by_another_company | account_binding_conflict | store_conflict (the
--                                    owner row vanished concurrently; nothing written, safe to retry).
--                                  SECURITY DEFINER (G re-check NB-2: service_role has no UPDATE on invitations any
--                                  more, so the CAS runs as the table owner), search_path = '', schema-qualified.
--                                  p_member_id must be derived from the verified sign-in, never request input (the
--                                  caller pin).
--
-- MEMBERSHIP (G-080D N-1, defence in depth at the definer boundary; the writers check it too, the database does not
-- rely on them): the definers read public.user_company_roles (the canonical membership table: user_id, company_id,
-- role, status = 'active'). A Company Admin is an active row whose role, normalised EXACTLY as 002's
-- tpig_record_acceptance (trim ALL leading / trailing whitespace, upper-case, whitespace runs -> '_'), is ADMIN,
-- COMPANYADMIN or COMPANY_ADMIN; a member is any active row. Inviter and granter: active Company Admin; invitee (at
-- create AND at redeem), grantee and consenting owner: active member. The preflight checks the table, its columns
-- and that the applying role (the definers' owner) can read it unfiltered by RLS, and lock it (UPDATE privilege).
-- MEMBERSHIP LOCK (G-080E NB-A1): every matched membership row is read FOR SHARE and held to the end of the calling
-- transaction, so a removal or demotion cannot slip between the check and the CAS / INSERT / UPDATE that follows.
-- WHY FOR SHARE, the weakest lock that blocks the real removal paths: the app removes a member with a DELETE
-- (backend/services/userManagementService.ts, conditional .delete() on id + role) AND deactivates / demotes / re-invites
-- with an UPDATE of status / role on the existing row (backend/apiHandlers/company/usersShared.ts and
-- superAdmin/usersShared.ts, conditional .update()). The DELETE takes FOR UPDATE, which every row lock blocks; the
-- UPDATE of non-key columns takes FOR NO KEY UPDATE, which does NOT conflict with FOR KEY SHARE (so FOR KEY SHARE
-- would block only the DELETE) but DOES conflict with FOR SHARE. FOR NO KEY UPDATE / FOR UPDATE would also
-- serialise concurrent definer calls on the same member; FOR SHARE does not (shared locks are compatible). A removal
-- that waits on the lock proceeds when the definer commits; a definer that waits on a removal re-reads the committed
-- row (READ COMMITTED re-check) and refuses.
-- KNOWN WRITER SET of public.user_company_roles (production catalog read by the coordinator, 2026-12-09, + repo grep;
-- TS list completed per G-080F NB-F1, each verified on main 69db03aae):
--   TS : UPDATE - backend/apiHandlers/company/usersShared.ts, backend/apiHandlers/superAdmin/usersShared.ts,
--        pages/api/company/users.ts (:357), pages/api/company/users/[userId]/role.ts (:86),
--        pages/api/team/self-joined.ts (:75), pages/api/team/accept-invite.ts (:164),
--        pages/api/admin/revoke-super-admin.ts (:62), backend/apiHandlers/superAdmin/usersMutations.ts (:554),
--        backend/apiHandlers/superAdmin/usersRead.ts (:228), backend/apiHandlers/superAdmin/usersCreateShared.ts (:319),
--        backend/services/onboardingInvitationAcceptance.ts (:129), backend/services/userManagementService.ts (:124, :228);
--        DELETE - backend/services/userManagementService.ts, pages/api/company/users.ts (:421),
--        pages/api/company/users/reinvite.ts (:185), pages/api/team/self-joined.ts (:105),
--        pages/api/super-admin/companies.ts (:427), backend/apiHandlers/superAdmin/usersMutations.ts (:402).
--        (soft_delete_company reaches the rows only indirectly, through disable_company_cascade below.)
--        Line numbers are as of main 69db03aae; the rule below holds for any row-level UPDATE / DELETE, wherever it is.
--   SQL: activate_invitation_membership(uuid, uuid, timestamptz) (UPDATE, activation); assign_super_admin(uuid, uuid)
--        (UPDATE); disable_company_cascade(uuid, uuid, text) (UPDATE, company-wide deactivation);
--        hard_delete_company(uuid, uuid, text) (DELETE); and the trigger trg_guard_super_admin_membership_company
--        (BEFORE INSERT OR UPDATE OF role, status, company_id).
--   Every one is a row-level UPDATE or DELETE of user_company_roles rows, which FOR SHARE blocks.
-- COMPANY LOCK (G-080E follow-up): disable_company_cascade and hard_delete_company lock the companies row FOR UPDATE
-- FIRST and only then update / delete the company's membership rows. A definer that took a membership row and only
-- later touched the companies row (the FK checks of the owner / binding / invitation / grant INSERTs take FOR KEY
-- SHARE on it) would form a cycle with them (definer: membership -> companies; cascade: companies -> membership:
-- a deadlock). So every membership-checking definer first takes FOR KEY SHARE on the companies row of
-- p_organization_id, the same order as the cascade. FOR KEY SHARE conflicts only with FOR UPDATE / a DELETE of the
-- company (the cascade, hard delete), never with another definer.
-- LOCK ORDER (every definer): companies row (FOR KEY SHARE) -> membership row(s) (FOR SHARE; consent takes them
-- before the grant row) -> the invitation CAS / grant row -> the 073 owner row (FOR KEY SHARE) -> the binding. The
-- cascade and hard delete take companies -> membership, and a writer that removes a member and then revokes grants /
-- invitations takes membership -> grants / invitations, so all orders agree. Replayed: the K1 / K2 concurrency, a
-- removal / demotion against each definer, and disable_company_cascade's exact lock / UPDATE sequence interleaved
-- with a redeem (a mutant without the company lock deadlocks there).
-- Still checked by the WRITERS only: audit entries go to the existing audit path (as 060). No triggers. Every caller
-- of every RPC, and every direct read of the grants / direct write of either table, is pinned by
-- backend/tests/unit/salesnavRedeemCallerPopulation.test.ts (allow-lists).
-- RAW SQL CALLERS (G-080D N-5): call a set-returning / composite RPC as `SELECT * FROM f(...)`, NEVER as
-- `SELECT (f(...)).*`, which evaluates the function once per output column (create_salesnav_account_invitation
-- would then INSERT twice). No migration calls these functions (pinned by the .sql scan in the population test).
--
-- Grants (REVOKE ALL first from PUBLIC, anon, authenticated, authenticator AND service_role - the hosted default ACL
-- grants ALL on new tables and EXECUTE on new functions - then exactly):
--   salesnav_account_invitations   service_role SELECT ONLY (no INSERT, no UPDATE of any column, no DELETE): create,
--                                  revoke and redeem go through the three DEFINER RPCs.
--   salesnav_account_usage_grants  service_role SELECT ONLY. No INSERT, no UPDATE (table or column), no DELETE: create,
--                                  consent and revoke go through the three DEFINER RPCs.
--   the seven functions            EXECUTE service_role only
-- RLS on (not forced), no policies (service_role bypasses RLS; the DEFINER functions run as the table owner; anon /
-- authenticated have nothing).
-- Postconditions below RAISE on any mismatch, both directions. Rollback: rollbacks/
-- salesnav_account_invitations_and_usage_grants_rollback.sql (REFUSES while either table has rows, unless the session
-- acknowledgement omnivyra.snig_rollback_ack = 'discard-sn-invitations-grants' is set).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- PREFLIGHT ---------------------------------------------------------------------------------------------------------
DO $preflight$
DECLARE r text; v_rel text;
BEGIN
  -- nothing of 080 may exist (a same-named relation of any kind, or any function of those names)
  FOREACH v_rel IN ARRAY ARRAY['public.salesnav_account_invitations', 'public.salesnav_account_usage_grants',
                               'public.snai_one_open_per_invitee', 'public.snag_one_active_per_grantee'] LOOP
    IF to_regclass(v_rel) IS NOT NULL THEN
      RAISE EXCEPTION 'SNIG preflight: % already exists - refusing to re-apply 20270316000080', v_rel;
    END IF;
  END LOOP;
  FOREACH v_rel IN ARRAY ARRAY['redeem_salesnav_account_invitation', 'salesnav_usage_grant_usable',
                               'create_salesnav_usage_grant', 'consent_salesnav_usage_grant',
                               'revoke_salesnav_usage_grants', 'create_salesnav_account_invitation',
                               'revoke_salesnav_account_invitation'] LOOP
    IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND p.proname = v_rel) THEN
      RAISE EXCEPTION 'SNIG preflight: a function public.% already exists - refusing to re-apply 20270316000080', v_rel;
    END IF;
  END LOOP;

  -- prerequisites: companies, and 073's owner + bindings tables with the keys the RPCs rely on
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
  -- membership (G-080D N-1): the definers read public.user_company_roles (user_id uuid, company_id uuid, role and status
  -- of a character type). The applying role (their owner) must be able to SELECT it, and RLS must not filter it for
  -- that role (it owns the table, or bypasses RLS, or RLS is off on it); otherwise every membership check would fail.
  IF to_regclass('public.user_company_roles') IS NULL THEN
    RAISE EXCEPTION 'SNIG preflight: public.user_company_roles (the membership table the definers read) is missing';
  END IF;
  IF (SELECT string_agg(a.attname || ':' || CASE WHEN a.attname IN ('role', 'status') THEN t.typcategory::text
                                                 ELSE format_type(a.atttypid, a.atttypmod) END, ',' ORDER BY a.attname)
        FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
       WHERE a.attrelid = 'public.user_company_roles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('user_id', 'company_id', 'role', 'status'))
     IS DISTINCT FROM 'company_id:uuid,role:S,status:S,user_id:uuid' THEN
    RAISE EXCEPTION 'SNIG preflight: public.user_company_roles columns are not user_id uuid, company_id uuid, role / status text';
  END IF;
  IF NOT has_table_privilege(current_user, 'public.user_company_roles', 'SELECT') THEN
    RAISE EXCEPTION 'SNIG preflight: the applying role % cannot SELECT public.user_company_roles', current_user;
  END IF;
  -- the definers lock the companies row FOR KEY SHARE first (COMPANY LOCK in the header): same requirements as above
  IF NOT has_any_column_privilege(current_user, 'public.companies', 'UPDATE') THEN
    RAISE EXCEPTION 'SNIG preflight: the applying role % cannot lock rows of public.companies (no UPDATE privilege)', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles ro WHERE ro.rolname = current_user AND (ro.rolsuper OR ro.rolbypassrls))
     AND (SELECT c.relrowsecurity
                 AND (c.relforcerowsecurity
                      OR c.relowner IS DISTINCT FROM (SELECT ro.oid FROM pg_roles ro WHERE ro.rolname = current_user))
            FROM pg_class c WHERE c.oid = 'public.companies'::regclass) THEN
    RAISE EXCEPTION 'SNIG preflight: RLS on public.companies would filter the applying role % (not the owner or FORCE RLS, no BYPASSRLS)', current_user;
  END IF;
  -- the definers lock the matched rows FOR SHARE, which needs UPDATE privilege on at least one column (G-080E NB-A1)
  IF NOT has_any_column_privilege(current_user, 'public.user_company_roles', 'UPDATE') THEN
    RAISE EXCEPTION 'SNIG preflight: the applying role % cannot lock rows of public.user_company_roles (no UPDATE privilege)', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles ro WHERE ro.rolname = current_user AND (ro.rolsuper OR ro.rolbypassrls))
     AND (SELECT c.relrowsecurity
                 AND (c.relforcerowsecurity
                      OR c.relowner IS DISTINCT FROM (SELECT ro.oid FROM pg_roles ro WHERE ro.rolname = current_user))
            FROM pg_class c WHERE c.oid = 'public.user_company_roles'::regclass) THEN
    RAISE EXCEPTION 'SNIG preflight: RLS on public.user_company_roles would filter the applying role % (not the owner or FORCE RLS, no BYPASSRLS)', current_user;
  END IF;
  -- the one INVOKER function (salesnav_usage_grant_usable) runs as service_role and reads the 073 bindings
  IF NOT has_table_privilege('service_role', 'public.salesnav_member_bindings', 'SELECT') THEN
    RAISE EXCEPTION 'SNIG preflight: service_role lacks SELECT on salesnav_member_bindings (073 grants; usable() reads it)';
  END IF;
  -- the DEFINER functions run as the applying role (their owner): it must OWN both 073 tables (so 073's RLS, whose
  -- only policy is TO service_role, does not hide rows from it) or be a superuser / BYPASSRLS role
  IF NOT EXISTS (SELECT 1 FROM pg_roles ro WHERE ro.rolname = current_user AND (ro.rolsuper OR ro.rolbypassrls))
     AND ((SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.salesnav_member_owner'::regclass)
            IS DISTINCT FROM (SELECT ro.oid FROM pg_roles ro WHERE ro.rolname = current_user)
          OR (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.salesnav_member_bindings'::regclass)
            IS DISTINCT FROM (SELECT ro.oid FROM pg_roles ro WHERE ro.rolname = current_user)) THEN
    RAISE EXCEPTION 'SNIG preflight: the applying role % neither owns both 073 tables nor bypasses RLS - the SECURITY DEFINER functions could not see 073 rows', current_user;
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
  -- ONE transport per invitation; extension + rpa = two rows
  transport           text        NOT NULL
    CONSTRAINT snai_transport_chk CHECK (transport IN ('extension', 'rpa')),
  -- always the default (create_salesnav_account_invitation never sets it); the redeem CAS also requires <= now()
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  redeemed_at         timestamptz,
  redeemed_member_id  text,
  revoked_at          timestamptz,
  revoked_by          uuid,
  revoke_reason       text,
  -- at most 7 days; '168 hours' (not '7 days') so the bound never depends on the session TimeZone / DST
  CONSTRAINT snai_expiry_chk CHECK (expires_at > created_at AND expires_at <= created_at + interval '168 hours'),
  CONSTRAINT snai_redeemed_together_chk CHECK ((redeemed_at IS NULL) = (redeemed_member_id IS NULL)),
  CONSTRAINT snai_redeemed_member_chk CHECK (redeemed_member_id IS NULL OR redeemed_member_id ~ '^ACoAA[A-Za-z0-9_-]{10,80}$'),
  -- revoked_at, revoked_by and revoke_reason: all three or none
  CONSTRAINT snai_revoked_together_chk CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)
                                              AND (revoked_at IS NULL) = (revoke_reason IS NULL)),
  CONSTRAINT snai_revoke_reason_chk CHECK (revoke_reason IS NULL
                                           OR revoke_reason IN ('admin_revoked', 'invitee_removed', 'superseded', 'expired')),
  CONSTRAINT snai_redeemed_or_revoked_chk CHECK (redeemed_at IS NULL OR revoked_at IS NULL)
);
-- one OPEN invitation per (company, invitee, transport)
CREATE UNIQUE INDEX IF NOT EXISTS snai_one_open_per_invitee
  ON public.salesnav_account_invitations (organization_id, invitee_user_id, transport)
  WHERE redeemed_at IS NULL AND revoked_at IS NULL;

-- 2. usage grants (history; independent of the 073 owner row) -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.salesnav_account_usage_grants (
  id                  uuid        NOT NULL DEFAULT gen_random_uuid()
    CONSTRAINT salesnav_account_usage_grants_pkey PRIMARY KEY,
  organization_id     uuid        NOT NULL
    CONSTRAINT snag_org_fkey REFERENCES public.companies (id) ON DELETE CASCADE,
  -- canonical member id; that THIS company owns it is checked by create_salesnav_usage_grant (the only writer)
  member_id           text        NOT NULL,
  -- an ordinary user of the company allowed to run extractions on the account (checked by the writer)
  grantee_user_id     uuid        NOT NULL,
  -- a Company Admin (checked by the writer)
  granted_by          uuid        NOT NULL,
  granted_at          timestamptz NOT NULL DEFAULT now(),
  -- the account owner's consent (consent_salesnav_usage_grant); USABLE only per salesnav_usage_grant_usable()
  owner_user_id       uuid,
  owner_consented_at  timestamptz,
  revoked_at          timestamptz,
  revoked_by          uuid,
  revoke_reason       text,
  CONSTRAINT snag_consent_together_chk CHECK ((owner_user_id IS NULL) = (owner_consented_at IS NULL)),
  CONSTRAINT snag_revoked_together_chk CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT snag_revoke_reason_chk CHECK (revoke_reason IS NULL
                                           OR (revoked_at IS NOT NULL AND length(revoke_reason) BETWEEN 1 AND 500))
);
-- one unrevoked grant per (company, account, grantee)
CREATE UNIQUE INDEX IF NOT EXISTS snag_one_active_per_grantee
  ON public.salesnav_account_usage_grants (organization_id, member_id, grantee_user_id)
  WHERE revoked_at IS NULL;

-- 3. the redeem RPC (DEFINER: service_role has no UPDATE on invitations) -------------------------------------------
--    touches: companies (read FOR KEY SHARE), user_company_roles (read FOR SHARE: the invitee must STILL be an active
--    member of p_organization_id), invitations
--    (the CAS UPDATE, then a read to explain a refusal), salesnav_member_owner (INSERT ... ON CONFLICT DO NOTHING, read
--    FOR KEY SHARE), salesnav_member_bindings (read, INSERT). Nothing else.
CREATE FUNCTION public.redeem_salesnav_account_invitation(
  p_invitation_id uuid, p_user_id uuid, p_organization_id uuid, p_member_id text, p_transport text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_inv record; v_owner uuid; v_bound text; v_refusal text := NULL;
BEGIN
  IF p_invitation_id IS NULL OR p_user_id IS NULL OR p_organization_id IS NULL
     OR p_member_id IS NULL OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$'
     OR p_transport IS NULL OR p_transport NOT IN ('extension', 'rpa') THEN
    RETURN 'invalid_arguments';
  END IF;
  -- defence in depth (G-080D N-1): the invitee must STILL be an ACTIVE member of the company at redeem time. A user of
  -- another company holding (or guessing) this company's invitation id gets invitee_not_member and nothing is written.
  -- COMPANY LOCK (header): the companies row first, the same order as disable_company_cascade / hard_delete_company
  PERFORM 1 FROM public.companies c WHERE c.id = p_organization_id FOR KEY SHARE;
  -- G-080E NB-A1: the matched membership row is locked FOR SHARE until this transaction ends (see MEMBERSHIP LOCK in
  -- the header): a concurrent removal / demotion (an UPDATE of status or role, or a DELETE) waits for this redeem,
  -- and if it committed first this check re-reads the new row version and refuses.
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_user_id AND r.company_id = p_organization_id AND r.status = 'active'
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'invitee_not_member';
  END IF;

  BEGIN   -- sub-transaction: any refusal below undoes the CAS and the owner claim
    -- CAS: only the open, unexpired, already-created invitation of THIS invitee in THIS company, for THIS transport
    UPDATE public.salesnav_account_invitations i
       SET redeemed_at = pg_catalog.now(), redeemed_member_id = p_member_id
     WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id AND i.invitee_user_id = p_user_id
       AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > pg_catalog.now()
       AND i.created_at <= pg_catalog.now() AND i.transport = p_transport;
    IF NOT FOUND THEN
      -- nothing was written; say why (only to the invitee of that company: anyone else gets invitation_not_found)
      SELECT i.redeemed_at, i.revoked_at, i.expires_at, i.created_at, i.transport INTO v_inv
        FROM public.salesnav_account_invitations i
       WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id AND i.invitee_user_id = p_user_id;
      IF NOT FOUND THEN RETURN 'invitation_not_found'; END IF;
      RETURN CASE WHEN v_inv.redeemed_at IS NOT NULL THEN 'invitation_redeemed'
                  WHEN v_inv.revoked_at IS NOT NULL THEN 'invitation_revoked'
                  WHEN v_inv.expires_at <= pg_catalog.now() THEN 'invitation_expired'
                  WHEN v_inv.transport <> p_transport THEN 'transport_not_invited'
                  -- created_at in the future (a writer-supplied created_at), or changed concurrently
                  ELSE 'invitation_not_open' END;
    END IF;

    -- the owner claim (073: ONE company per member), or the proof that THIS company already owns it. The row is
    -- locked FOR KEY SHARE: that only DELAYS a concurrent give-back DELETE of the owner row until this transaction
    -- ends; it does not prevent it. The give-back race itself is closed by migration 20270316000090
    -- (salesnav_release_member_owner: locks the owner row FOR UPDATE, checks for bindings, deletes only when none),
    -- which store.ts's compensation now uses instead of a raw DELETE.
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

-- 4. the usability rule (every B3 / D reader calls this) -----------------------------------------------------------
CREATE FUNCTION public.salesnav_usage_grant_usable(p_organization_id uuid, p_member_id text, p_grantee_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT p_organization_id IS NOT NULL AND p_member_id IS NOT NULL AND p_grantee_user_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.salesnav_account_usage_grants g
        WHERE g.organization_id = p_organization_id AND g.member_id = p_member_id
          AND g.grantee_user_id = p_grantee_user_id
          AND g.revoked_at IS NULL
          AND g.owner_user_id IS NOT NULL AND g.owner_consented_at IS NOT NULL
          -- the CONSENTING user still holds a binding of that member in that company (any transport)
          AND EXISTS (SELECT 1 FROM public.salesnav_member_bindings b
                       WHERE b.organization_id = p_organization_id AND b.user_id = g.owner_user_id
                         AND b.member_id = p_member_id))
$fn$;

-- 5. create a grant (DEFINER: the only INSERT path) -----------------------------------------------------------------
--    touches: companies (read FOR KEY SHARE), user_company_roles (read FOR SHARE: granter = active Company Admin,
--    grantee = active member), salesnav_member_owner
--    (read FOR KEY SHARE), usage grants (INSERT). Nothing else.
CREATE FUNCTION public.create_salesnav_usage_grant(
  p_organization_id uuid, p_member_id text, p_grantee_user_id uuid, p_granted_by uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_owner uuid; v_con text;
BEGIN
  IF p_organization_id IS NULL OR p_grantee_user_id IS NULL OR p_granted_by IS NULL
     OR p_member_id IS NULL OR p_member_id OPERATOR(pg_catalog.!~) '^ACoAA[A-Za-z0-9_-]{10,80}$' THEN
    RETURN 'invalid_arguments';
  END IF;
  -- defence in depth (G-080D N-1): the granter is an ACTIVE Company Admin of the company (the SAME role normalisation
  -- as 002's tpig_record_acceptance: trim ALL leading/trailing whitespace, upper-case, whitespace runs -> '_';
  -- ADMIN / COMPANYADMIN / COMPANY_ADMIN), and the grantee an ACTIVE member (any role)
  -- COMPANY LOCK (header): the companies row first, the same order as disable_company_cascade / hard_delete_company
  PERFORM 1 FROM public.companies c WHERE c.id = p_organization_id FOR KEY SHARE;
  -- G-080E NB-A1: both matched membership rows are locked FOR SHARE (MEMBERSHIP LOCK in the header)
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_granted_by AND r.company_id = p_organization_id AND r.status = 'active'
     AND pg_catalog.regexp_replace(pg_catalog.upper(pg_catalog.regexp_replace(r.role, '^[[:space:]]+|[[:space:]]+$', '', 'g')),
                                   '[[:space:]]+', '_', 'g') IN ('COMPANY_ADMIN', 'COMPANYADMIN', 'ADMIN')
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'granter_not_company_admin';
  END IF;
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_grantee_user_id AND r.company_id = p_organization_id AND r.status = 'active'
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'grantee_not_member';
  END IF;
  -- THIS company must own the account; the lock delays a concurrent give-back of the owner row until we commit
  SELECT o.organization_id INTO v_owner
    FROM public.salesnav_member_owner o WHERE o.member_id = p_member_id
     FOR KEY SHARE;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_organization_id THEN
    RETURN 'member_not_owned';   -- missing or another company's: never says which
  END IF;
  BEGIN
    INSERT INTO public.salesnav_account_usage_grants (organization_id, member_id, grantee_user_id, granted_by)
    VALUES (p_organization_id, p_member_id, p_grantee_user_id, p_granted_by);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
    IF v_con = 'snag_one_active_per_grantee' THEN
      RETURN 'grant_exists';
    END IF;
    RAISE;
  END;
  RETURN 'created';
END
$fn$;

-- 6. the account owner's consent (DEFINER: the only path that sets owner_user_id / owner_consented_at) --------------
--    touches: companies (read FOR KEY SHARE), user_company_roles (read FOR SHARE: the owner is an active member),
--    usage grants (read FOR UPDATE, UPDATE),
--    salesnav_member_owner and salesnav_member_bindings (read FOR KEY SHARE). Nothing else.
CREATE FUNCTION public.consent_salesnav_usage_grant(p_grant_id uuid, p_organization_id uuid, p_owner_user_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_g record; v_owner uuid;
BEGIN
  IF p_grant_id IS NULL OR p_organization_id IS NULL OR p_owner_user_id IS NULL THEN
    RETURN 'invalid_arguments';
  END IF;
  -- lock order (LOCK ORDER in the header): the companies row (FOR KEY SHARE), the consenting owner's membership row
  -- (FOR SHARE; G-080E NB-A1), then the grant row, then the 073 owner row, then the binding row
  PERFORM 1 FROM public.companies c WHERE c.id = p_organization_id FOR KEY SHARE;
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_owner_user_id AND r.company_id = p_organization_id AND r.status = 'active'
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'owner_not_member';
  END IF;
  SELECT g.member_id, g.revoked_at, g.owner_user_id INTO v_g
    FROM public.salesnav_account_usage_grants g
   WHERE g.id = p_grant_id AND g.organization_id = p_organization_id
     FOR UPDATE;
  IF NOT FOUND THEN RETURN 'grant_not_found'; END IF;
  IF v_g.revoked_at IS NOT NULL THEN RETURN 'grant_revoked'; END IF;
  IF v_g.owner_user_id IS NOT NULL THEN RETURN 'already_consented'; END IF;
  SELECT o.organization_id INTO v_owner
    FROM public.salesnav_member_owner o WHERE o.member_id = v_g.member_id
     FOR KEY SHARE;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_organization_id THEN
    RETURN 'not_the_account_owner';
  END IF;
  -- p_owner_user_id must CURRENTLY hold a binding of that member in that company (any transport); locked so a
  -- concurrent unlink waits until this consent commits (usable() re-checks the binding on every read anyway)
  PERFORM 1 FROM public.salesnav_member_bindings b
    WHERE b.organization_id = p_organization_id AND b.user_id = p_owner_user_id AND b.member_id = v_g.member_id
      FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN 'not_the_account_owner';
  END IF;
  UPDATE public.salesnav_account_usage_grants g
     SET owner_user_id = p_owner_user_id, owner_consented_at = pg_catalog.now()
   WHERE g.id = p_grant_id;
  RETURN 'consented';
END
$fn$;

-- 7. revoke grants (DEFINER: the only path that sets revoked_*; nothing can clear them) ------------------------------
--    touches public.salesnav_account_usage_grants only (one UPDATE; no other table, no read-then-write)
CREATE FUNCTION public.revoke_salesnav_usage_grants(
  p_organization_id uuid, p_member_id text, p_owner_user_id uuid, p_grant_id uuid, p_actor uuid, p_reason text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_n integer;
BEGIN
  IF p_organization_id IS NULL OR p_member_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_arguments';
  END IF;
  IF p_reason IS NULL
     OR p_reason NOT IN ('owner_unlinked', 'admin_revoked', 'grantee_removed', 'owner_revoked') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'revoke_reason_not_allowed';
  END IF;
  -- p_grant_id NULL and p_owner_user_id NULL: EVERY unrevoked grant of that member in that company
  UPDATE public.salesnav_account_usage_grants g
     SET revoked_at = pg_catalog.now(), revoked_by = p_actor, revoke_reason = p_reason
   WHERE g.revoked_at IS NULL
     AND g.organization_id = p_organization_id AND g.member_id = p_member_id
     AND (p_grant_id IS NULL OR g.id = p_grant_id)
     AND (p_owner_user_id IS NULL OR g.owner_user_id = p_owner_user_id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$fn$;

-- 8. create an invitation (DEFINER: the only INSERT path; created_at is always the default) -------------------------
--    touches: companies (read FOR KEY SHARE), user_company_roles (read FOR SHARE: inviter = active Company Admin,
--    invitee = active member), invitations (one
--    INSERT). Nothing else.
CREATE FUNCTION public.create_salesnav_account_invitation(
  p_organization_id uuid, p_invitee_user_id uuid, p_invited_by uuid, p_transport text, p_expires_at timestamptz,
  OUT code text, OUT invitation_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_con text;
BEGIN
  invitation_id := NULL;
  IF p_organization_id IS NULL OR p_invitee_user_id IS NULL OR p_invited_by IS NULL OR p_expires_at IS NULL
     OR p_transport IS NULL OR p_transport NOT IN ('extension', 'rpa') THEN
    code := 'invalid_arguments'; RETURN;
  END IF;
  -- the same bound the CHECK enforces against created_at = now(), refused with a closed code instead of 23514
  IF p_expires_at <= pg_catalog.now() OR p_expires_at > pg_catalog.now() + interval '168 hours' THEN
    code := 'expiry_out_of_range'; RETURN;
  END IF;
  -- defence in depth (G-080D N-1): the inviter is an ACTIVE Company Admin of the company (002's normalisation), the
  -- invitee an ACTIVE member (any role)
  -- COMPANY LOCK (header): the companies row first, the same order as disable_company_cascade / hard_delete_company
  PERFORM 1 FROM public.companies c WHERE c.id = p_organization_id FOR KEY SHARE;
  IF NOT FOUND THEN
    code := 'company_not_found'; RETURN;
  END IF;
  -- G-080E NB-A1: both matched membership rows are locked FOR SHARE (MEMBERSHIP LOCK in the header)
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_invited_by AND r.company_id = p_organization_id AND r.status = 'active'
     AND pg_catalog.regexp_replace(pg_catalog.upper(pg_catalog.regexp_replace(r.role, '^[[:space:]]+|[[:space:]]+$', '', 'g')),
                                   '[[:space:]]+', '_', 'g') IN ('COMPANY_ADMIN', 'COMPANYADMIN', 'ADMIN')
     FOR SHARE;
  IF NOT FOUND THEN
    code := 'inviter_not_company_admin'; RETURN;
  END IF;
  PERFORM 1 FROM public.user_company_roles r
   WHERE r.user_id = p_invitee_user_id AND r.company_id = p_organization_id AND r.status = 'active'
     FOR SHARE;
  IF NOT FOUND THEN
    code := 'invitee_not_member'; RETURN;
  END IF;
  BEGIN
    INSERT INTO public.salesnav_account_invitations (organization_id, invitee_user_id, invited_by, transport, expires_at)
    VALUES (p_organization_id, p_invitee_user_id, p_invited_by, p_transport, p_expires_at)
    RETURNING id INTO invitation_id;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
      IF v_con = 'snai_one_open_per_invitee' THEN
        invitation_id := NULL; code := 'invitation_exists'; RETURN;
      END IF;
      RAISE;
    WHEN foreign_key_violation THEN
      GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
      IF v_con = 'snai_org_fkey' THEN
        invitation_id := NULL; code := 'company_not_found'; RETURN;
      END IF;
      RAISE;
  END;
  code := 'created';
END
$fn$;

-- 9. revoke an invitation (DEFINER: the only path that sets revoked_*; nothing can clear them) ----------------------
--    touches public.salesnav_account_invitations only (one UPDATE; no read-then-write)
CREATE FUNCTION public.revoke_salesnav_account_invitation(
  p_organization_id uuid, p_invitation_id uuid, p_actor uuid, p_reason text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_n integer;
BEGIN
  IF p_organization_id IS NULL OR p_invitation_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_arguments';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('admin_revoked', 'invitee_removed', 'superseded', 'expired') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'revoke_reason_not_allowed';
  END IF;
  UPDATE public.salesnav_account_invitations i
     SET revoked_at = pg_catalog.now(), revoked_by = p_actor, revoke_reason = p_reason
   WHERE i.id = p_invitation_id AND i.organization_id = p_organization_id
     AND i.revoked_at IS NULL AND i.redeemed_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$fn$;

-- RLS + grants ------------------------------------------------------------------------------------------------------
ALTER TABLE public.salesnav_account_invitations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_account_usage_grants ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.salesnav_account_invitations  FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON TABLE public.salesnav_account_usage_grants FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT SELECT ON TABLE public.salesnav_account_invitations  TO service_role;
GRANT SELECT ON TABLE public.salesnav_account_usage_grants TO service_role;

REVOKE ALL ON FUNCTION public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.salesnav_usage_grant_usable(uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_usage_grant_usable(uuid, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_salesnav_usage_grant(uuid, text, uuid, uuid)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.create_salesnav_usage_grant(uuid, text, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.consent_salesnav_usage_grant(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.consent_salesnav_usage_grant(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.revoke_salesnav_usage_grants(uuid, text, uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_salesnav_usage_grants(uuid, text, uuid, uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.create_salesnav_account_invitation(uuid, uuid, uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.create_salesnav_account_invitation(uuid, uuid, uuid, text, timestamptz) TO service_role;
REVOKE ALL ON FUNCTION public.revoke_salesnav_account_invitation(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_salesnav_account_invitation(uuid, uuid, uuid, text) TO service_role;

-- POSTCONDITIONS (each RAISEs; both directions) ---------------------------------------------------------------------
DO $verify$
DECLARE
  t text; r text; p text; v_owner text; v_got text; v_want text; v_extra text; v_missing text;
  v_privs text[]; v_fn oid; v_n integer; f record; v_letters text; v_want_privs text[];
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);   -- deparsed text is schema-qualified where it must be

  -- 1. exact column sets (name:type:not-null:has-default, in order)
  SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.atthasdef::text, ', ' ORDER BY a.attnum)
    INTO v_got FROM pg_attribute a
   WHERE a.attrelid = 'public.salesnav_account_invitations'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  v_want := 'id:uuid:true:true, organization_id:uuid:true:false, invitee_user_id:uuid:true:false, invited_by:uuid:true:false, '
         || 'transport:text:true:false, created_at:timestamp with time zone:true:true, expires_at:timestamp with time zone:true:false, '
         || 'redeemed_at:timestamp with time zone:false:false, redeemed_member_id:text:false:false, '
         || 'revoked_at:timestamp with time zone:false:false, revoked_by:uuid:false:false, revoke_reason:text:false:false';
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
                                     || 'snai_revoke_reason_chk,snai_revoked_together_chk,snai_transport_chk'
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
  --   CREATE UNIQUE INDEX snai_one_open_per_invitee ON public.salesnav_account_invitations USING btree (organization_id, invitee_user_id, transport) WHERE ((redeemed_at IS NULL) AND (revoked_at IS NULL))
  --     md5 af51a819968bef3f930f27c257664df2
  --   CREATE UNIQUE INDEX snag_one_active_per_grantee ON public.salesnav_account_usage_grants USING btree (organization_id, member_id, grantee_user_id) WHERE (revoked_at IS NULL)
  --     md5 4bee3ea0215bfe8c24582e28dc8b99b9
  SELECT string_agg(r2.relname || ':' || x.indisunique::text || ':' || x.indisvalid::text || ':' || md5(pg_get_indexdef(x.indexrelid)), ' ; ' ORDER BY r2.relname)
    INTO v_got FROM pg_index x JOIN pg_class r2 ON r2.oid = x.indexrelid
   WHERE x.indrelid = 'public.salesnav_account_invitations'::regclass AND NOT x.indisprimary;
  IF v_got IS DISTINCT FROM 'snai_one_open_per_invitee:true:true:af51a819968bef3f930f27c257664df2' THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations indexes are %', v_got;
  END IF;
  SELECT string_agg(r2.relname || ':' || x.indisunique::text || ':' || x.indisvalid::text || ':' || md5(pg_get_indexdef(x.indexrelid)), ' ; ' ORDER BY r2.relname)
    INTO v_got FROM pg_index x JOIN pg_class r2 ON r2.oid = x.indexrelid
   WHERE x.indrelid = 'public.salesnav_account_usage_grants'::regclass AND NOT x.indisprimary;
  IF v_got IS DISTINCT FROM 'snag_one_active_per_grantee:true:true:4bee3ea0215bfe8c24582e28dc8b99b9' THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants indexes are %', v_got;
  END IF;

  -- 4. foreign keys: exactly one per table, to public.companies, validated, ON DELETE CASCADE (confdeltype c). The
  --    usage grants table has NO FK to salesnav_member_owner (an owner-row delete must never delete grant rows).
  IF (SELECT string_agg(c.conname || ':' || c.convalidated::text || ':' || c.confdeltype::text || ':' || pg_get_constraintdef(c.oid), ' ; ' ORDER BY c.conname)
        FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.companies'::regclass)
     IS DISTINCT FROM 'snai_org_fkey:true:c:FOREIGN KEY (organization_id) REFERENCES public.companies(id) ON DELETE CASCADE'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_invitations'::regclass AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_invitations FK must be exactly snai_org_fkey -> public.companies(id) ON DELETE CASCADE';
  END IF;
  IF (SELECT string_agg(c.conname || ':' || c.convalidated::text || ':' || c.confdeltype::text || ':' || pg_get_constraintdef(c.oid), ' ; ' ORDER BY c.conname)
        FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.companies'::regclass)
     IS DISTINCT FROM 'snag_org_fkey:true:c:FOREIGN KEY (organization_id) REFERENCES public.companies(id) ON DELETE CASCADE'
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_account_usage_grants'::regclass AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'SNIG postcondition: salesnav_account_usage_grants FK must be exactly snag_org_fkey -> public.companies(id) ON DELETE CASCADE';
  END IF;

  -- 5..8 per table: RLS, policies, table ACL (both ways), column ACLs (both ways), triggers
  v_privs := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  IF current_setting('server_version_num')::int >= 170000 THEN
    v_privs := array_append(v_privs, 'MAINTAIN');
  END IF;
  FOREACH t IN ARRAY ARRAY['public.salesnav_account_invitations', 'public.salesnav_account_usage_grants'] LOOP
    IF t = 'public.salesnav_account_invitations' THEN
      v_letters := 'r';   v_want_privs := ARRAY['SELECT'];
    ELSE
      v_letters := 'r';   v_want_privs := ARRAY['SELECT'];
    END IF;
    IF NOT (SELECT c.relrowsecurity AND NOT c.relforcerowsecurity FROM pg_class c WHERE c.oid = t::regclass) THEN
      RAISE EXCEPTION 'SNIG postcondition: % row level security must be enabled and not forced', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy pl WHERE pl.polrelid = t::regclass) THEN
      RAISE EXCEPTION 'SNIG postcondition: % must have no RLS policy', t;
    END IF;

    -- relacl, as a set: apart from the owner exactly service_role with v_want_privs (no grant option)
    WITH acl AS (
      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
        FROM pg_class c, aclexplode(c.relacl) a
       WHERE c.oid = t::regclass AND a.grantee <> c.relowner
    ), want AS (
      SELECT 'service_role'::text AS grantee, w AS privilege_type, false AS is_grantable FROM unnest(v_want_privs) w
    )
    SELECT (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
           (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
      INTO v_extra, v_missing;
    IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: unexpected grants on %: %', t, v_extra; END IF;
    IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: missing grants on %: %', t, v_missing; END IF;
    -- relacl, as text: {[owner=.../owner,]service_role=<letters>/owner[,owner=.../owner]} and nothing else
    SELECT o.rolname INTO v_owner FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = t::regclass;
    IF NOT coalesce((SELECT c.relacl::text ~ ('^[{](' || v_owner || '=[a-zA-Z*]*/' || v_owner || ',)?service_role=' || v_letters || '/' || v_owner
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
      IF has_any_column_privilege(r, t, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'SNIG postcondition: % has a column privilege on %', r, t;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY v_privs LOOP
      IF has_table_privilege('service_role', t, p) <> (p = ANY (v_want_privs)) THEN
        RAISE EXCEPTION 'SNIG postcondition: service_role table privilege % on % is %, expected exactly %', p, t,
          has_table_privilege('service_role', t, p), v_want_privs;
      END IF;
    END LOOP;

    -- column ACLs, both ways: NONE on either table (attacl all NULL), and service_role can neither INSERT nor UPDATE
    -- any column of the usage grants (so nothing can set or clear revoked_at outside revoke_salesnav_usage_grants)
    SELECT string_agg(a.attname || '=' || a.attacl::text, ', ' ORDER BY a.attnum) INTO v_got
      FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL;
    IF v_got IS NOT NULL THEN
      RAISE EXCEPTION 'SNIG postcondition: column ACLs of % are %', t, v_got;
    END IF;
    IF (has_any_column_privilege('service_role', t, 'INSERT') OR has_any_column_privilege('service_role', t, 'UPDATE')
            OR NOT has_any_column_privilege('service_role', t, 'SELECT')) THEN
      RAISE EXCEPTION 'SNIG postcondition: service_role must hold SELECT only (no column INSERT / UPDATE) on %', t;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = t::regclass AND NOT g.tgisinternal) THEN
      RAISE EXCEPTION 'SNIG postcondition: % has a user trigger', t;
    END IF;
  END LOOP;

  -- 9. the seven functions: exactly one of each name; security mode; volatility; return type; pinned search_path;
  --    owner (the DEFINER ones: the owner of the usage grants table); proacl both ways = EXECUTE service_role only
  FOR f IN SELECT * FROM (VALUES
      ('redeem_salesnav_account_invitation', 'public.redeem_salesnav_account_invitation(uuid, uuid, uuid, text, text)', true, 'v', 'text'::regtype, 'search_path=""'),
      ('create_salesnav_account_invitation', 'public.create_salesnav_account_invitation(uuid, uuid, uuid, text, timestamptz)', true, 'v', 'record'::regtype, 'search_path=""'),
      ('revoke_salesnav_account_invitation', 'public.revoke_salesnav_account_invitation(uuid, uuid, uuid, text)', true, 'v', 'integer'::regtype, 'search_path=""'),
      ('salesnav_usage_grant_usable',        'public.salesnav_usage_grant_usable(uuid, text, uuid)',                   false, 's', 'boolean'::regtype, 'search_path=pg_catalog, public, pg_temp'),
      ('create_salesnav_usage_grant',        'public.create_salesnav_usage_grant(uuid, text, uuid, uuid)',            true,  'v', 'text'::regtype, 'search_path=""'),
      ('consent_salesnav_usage_grant',       'public.consent_salesnav_usage_grant(uuid, uuid, uuid)',                 true,  'v', 'text'::regtype, 'search_path=""'),
      ('revoke_salesnav_usage_grants',       'public.revoke_salesnav_usage_grants(uuid, text, uuid, uuid, uuid, text)', true, 'v', 'integer'::regtype, 'search_path=""')
    ) AS v(fname, fsig, fdefiner, fvol, fret, fconfig) LOOP
    IF (SELECT count(*) FROM pg_proc p2 JOIN pg_namespace n ON n.oid = p2.pronamespace
         WHERE n.nspname = 'public' AND p2.proname = f.fname) <> 1 THEN
      RAISE EXCEPTION 'SNIG postcondition: expected exactly one public.%', f.fname;
    END IF;
    v_fn := to_regprocedure(f.fsig);
    IF v_fn IS NULL THEN
      RAISE EXCEPTION 'SNIG postcondition: % is missing', f.fsig;
    END IF;
    IF (SELECT p2.prosecdef FROM pg_proc p2 WHERE p2.oid = v_fn) <> f.fdefiner THEN
      RAISE EXCEPTION 'SNIG postcondition: % must be SECURITY %', f.fname, CASE WHEN f.fdefiner THEN 'DEFINER' ELSE 'INVOKER' END;
    END IF;
    IF (SELECT p2.proconfig FROM pg_proc p2 WHERE p2.oid = v_fn) IS DISTINCT FROM ARRAY[f.fconfig] THEN
      RAISE EXCEPTION 'SNIG postcondition: % proconfig is %', f.fname, (SELECT p2.proconfig::text FROM pg_proc p2 WHERE p2.oid = v_fn);
    END IF;
    IF (SELECT p2.prorettype <> f.fret OR p2.provolatile <> f.fvol OR p2.proretset FROM pg_proc p2 WHERE p2.oid = v_fn) THEN
      RAISE EXCEPTION 'SNIG postcondition: % must return one % with volatility %', f.fname, f.fret, f.fvol;
    END IF;
    IF f.fdefiner AND (SELECT p2.proowner FROM pg_proc p2 WHERE p2.oid = v_fn)
                      IS DISTINCT FROM (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.salesnav_account_usage_grants'::regclass) THEN
      RAISE EXCEPTION 'SNIG postcondition: DEFINER % must be owned by the owner of salesnav_account_usage_grants', f.fname;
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
    IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: unexpected EXECUTE grants on %: %', f.fname, v_extra; END IF;
    IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNIG postcondition: missing EXECUTE grants on %: %', f.fname, v_missing; END IF;
    SELECT o.rolname INTO v_owner FROM pg_proc p2 JOIN pg_roles o ON o.oid = p2.proowner WHERE p2.oid = v_fn;
    IF NOT coalesce((SELECT p2.proacl::text ~ ('^[{](' || v_owner || '=X/' || v_owner || ',)?service_role=X/' || v_owner
                                               || '(,' || v_owner || '=X/' || v_owner || ')?[}]$')
                       FROM pg_proc p2 WHERE p2.oid = v_fn), false) THEN
      RAISE EXCEPTION 'SNIG postcondition: proacl of % is %', f.fname, (SELECT coalesce(p2.proacl::text, 'NULL (default: PUBLIC EXECUTE)') FROM pg_proc p2 WHERE p2.oid = v_fn);
    END IF;
    FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
      IF has_function_privilege(r, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'SNIG postcondition: % can EXECUTE %', r, f.fname;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'SNIG postcondition: service_role cannot EXECUTE %', f.fname;
    END IF;
  END LOOP;
  -- the DEFINER owner must still own both 073 tables (or bypass RLS), as the preflight required
  IF NOT EXISTS (SELECT 1 FROM pg_roles ro, pg_class c
                  WHERE c.oid = 'public.salesnav_account_usage_grants'::regclass AND ro.oid = c.relowner
                    AND (ro.rolsuper OR ro.rolbypassrls
                         OR (ro.oid = (SELECT c2.relowner FROM pg_class c2 WHERE c2.oid = 'public.salesnav_member_owner'::regclass)
                             AND ro.oid = (SELECT c3.relowner FROM pg_class c3 WHERE c3.oid = 'public.salesnav_member_bindings'::regclass)))) THEN
    RAISE EXCEPTION 'SNIG postcondition: the DEFINER owner can neither own the 073 tables nor bypass RLS';
  END IF;
END
$verify$;

COMMIT;
