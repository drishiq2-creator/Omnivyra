-- ============================================================================
-- outreach_recipient_sends + outreach_recipient_policies: the shared
-- per-recipient outreach safeguard (version 20270315000110)
-- prepared 2026-11-29 (Runtime Control Tower, Agent D) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY. On 2026-05-02 one recipient received 31 same-text LinkedIn DM actions
-- (12 executed, each a DISTINCT community_ai_actions row with its own extension
-- confirmation). Every existing guard is per ROW (lease CAS, R1-R3, the
-- executor idempotency key, entitlement claim) or per TARGET for bulk only
-- (bulkEngagementPriorSendGuard); nothing answers "has this PERSON already
-- received this message?" across rows, jobs, campaigns and sources.
-- Code: backend/services/outreachSafeguard/*.
--
-- WHAT THIS IS / IS NOT. A send LEDGER keyed by hashed recipient identities
-- (sha256 hex; no profile URL, handle, thread id or message text is stored) and
-- a tenant POLICY row. Not a suppression list (contact governance stays the
-- only "may this person be contacted at all" answer) and not a second
-- execution policy (communityAiPlatformPolicyService stays the kill switch).
-- The certainty of each send is NOT stored here: it is read from its
-- community_ai_actions row (classifyPersistedCertainty) at decision time.
--
-- WHAT CHANGES
--   1. public.outreach_recipient_sends: one row per decision (allowed = a
--      reservation that counts until released as proven-unsent; refused = an
--      audit row). RLS ENABLED, no policy. Partial UNIQUE (organization_id,
--      action_id) over live allowed rows: one reservation per action.
--   2. public.outreach_recipient_policies: per-tenant windows / limits, CHECK-
--      bounded (the code clamps to the same bounds; no row = safe defaults).
--   3. public.outreach_recipient_send_commit(...): under a transaction advisory
--      lock per (org, channel, recipient key) - sorted, so no deadlock - it
--      releases the reservations the caller proved unsent, records a refusal,
--      or reserves the send ONLY IF no live reservation for any of the keys
--      appeared that the caller's decision did not see (conflict otherwise). At most 64 keys per decision
--      (review R-6: the code refuses above that bound, never truncates).
--      That is the atomic half: no read-then-insert window.
--   4. Grants: REVOKE ALL FROM PUBLIC, anon, authenticated, service_role first
--      (Supabase default privileges); service_role then gets SELECT on the
--      ledger, SELECT/INSERT/UPDATE on the policy table, EXECUTE on the
--      function. Ledger writes happen only inside the SECURITY DEFINER function.
--   5. lock_timeout / statement_timeout for the DDL; the function carries its
--      own lock_timeout (a stuck lock is an error -> the caller fails closed).
--   6. Postconditions (count-only messages), ACLs proven both ways.
--
-- DEPLOY ORDER. Apply BEFORE setting OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED=true.
-- With the switch unset the code never reads these objects. With the switch on
-- and this migration absent every governed DM is refused
-- OUTREACH_SAFEGUARD_UNAVAILABLE (fail-closed by design).
-- Rollback: rollbacks/outreach_recipient_safeguard_rollback.sql.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF to_regclass('public.community_ai_actions') IS NULL THEN
    RAISE EXCEPTION 'ORS preflight: public.community_ai_actions is missing';
  END IF;
  IF to_regprocedure('public.gen_random_uuid()') IS NULL AND to_regprocedure('pg_catalog.gen_random_uuid()') IS NULL THEN
    RAISE EXCEPTION 'ORS preflight: gen_random_uuid() is missing';
  END IF;
END
$preflight$;

CREATE TABLE IF NOT EXISTS public.outreach_recipient_sends (
  id                 uuid        NOT NULL DEFAULT gen_random_uuid() CONSTRAINT outreach_recipient_sends_pkey PRIMARY KEY,
  organization_id    uuid        NOT NULL,
  channel            text        NOT NULL CONSTRAINT outreach_recipient_sends_channel_check CHECK (channel ~ '^[a-z_]{2,32}$'),
  action_id          uuid        NOT NULL,
  recipient_keys     text[]      NOT NULL CONSTRAINT outreach_recipient_sends_keys_check
                       -- review F110-1: every ELEMENT is exactly 64 hex. array_to_string skips NULLs and a comma inside one
                       -- element would read as two keys, so: no NULL element, no comma in any element, then the join test.
                       CHECK (cardinality(recipient_keys) BETWEEN 1 AND 64
                              AND array_position(recipient_keys, NULL) IS NULL
                              AND strpos(array_to_string(recipient_keys, ''), ',') = 0
                              AND array_to_string(recipient_keys, ',') ~ '^[0-9a-f]{64}(,[0-9a-f]{64})*$'),
  message_hash       text        NOT NULL CONSTRAINT outreach_recipient_sends_hash_check CHECK (message_hash ~ '^[0-9a-f]{64}$'),
  source             text        NOT NULL CONSTRAINT outreach_recipient_sends_source_check
                       CHECK (source IN ('manual', 'bulk', 'auto', 'scheduler', 'extension_handout', 'unknown')),
  decision           text        NOT NULL CONSTRAINT outreach_recipient_sends_decision_check CHECK (decision IN ('allowed', 'refused')),
  code               text        NOT NULL CONSTRAINT outreach_recipient_sends_code_check CHECK (code ~ '^[A-Z][A-Z_]{2,63}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  released_at        timestamptz,
  release_reason     text        CONSTRAINT outreach_recipient_sends_release_reason_check CHECK (release_reason IS NULL OR release_reason = 'action_not_sent'),
  CONSTRAINT outreach_recipient_sends_release_shape CHECK (
    (released_at IS NULL AND release_reason IS NULL)
    OR (decision = 'allowed' AND released_at IS NOT NULL AND release_reason IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_outreach_recipient_sends_live_action
  ON public.outreach_recipient_sends USING btree (organization_id, action_id)
  WHERE decision = 'allowed' AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_outreach_recipient_sends_live
  ON public.outreach_recipient_sends USING btree (organization_id, channel, created_at)
  WHERE decision = 'allowed' AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_outreach_recipient_sends_keys
  ON public.outreach_recipient_sends USING gin (recipient_keys);

ALTER TABLE public.outreach_recipient_sends ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.outreach_recipient_sends IS
  'Outreach safeguard ledger (Agent D 20270315000110): one row per send decision for a person (hashed identity keys, tenant-salted message hash; no identifiers, no content). allowed = a reservation that counts until released (its community_ai_actions row proven unsent); refused = audit. Written only by outreach_recipient_send_commit (SECURITY DEFINER).';

CREATE TABLE IF NOT EXISTS public.outreach_recipient_policies (
  organization_id          uuid        NOT NULL CONSTRAINT outreach_recipient_policies_pkey PRIMARY KEY,
  duplicate_window_seconds integer     NOT NULL DEFAULT 604800
    CONSTRAINT outreach_recipient_policies_duplicate_check CHECK (duplicate_window_seconds BETWEEN 3600 AND 7776000),
  frequency_window_seconds integer     NOT NULL DEFAULT 86400
    CONSTRAINT outreach_recipient_policies_frequency_window_check CHECK (frequency_window_seconds BETWEEN 3600 AND 2592000),
  max_sends_per_window     integer     NOT NULL DEFAULT 10
    CONSTRAINT outreach_recipient_policies_max_sends_check CHECK (max_sends_per_window BETWEEN 1 AND 100),
  min_gap_seconds          integer     NOT NULL DEFAULT 86400
    CONSTRAINT outreach_recipient_policies_min_gap_check CHECK (min_gap_seconds BETWEEN 0 AND 2592000),
  uncertain_hold_seconds   integer     NOT NULL DEFAULT 2592000
    CONSTRAINT outreach_recipient_policies_uncertain_hold_check CHECK (uncertain_hold_seconds BETWEEN 86400 AND 7776000),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  updated_by               uuid
);

ALTER TABLE public.outreach_recipient_policies ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.outreach_recipient_policies IS
  'Outreach safeguard tenant policy (Agent D 20270315000110): per-recipient duplicate window, frequency limit, automated follow-up gap and lost-response hold. No row = the code defaults (7d / 10 per 24h / 24h / 30d).';

-- ----------------------------------------------------------------------------
-- commit (the atomic half)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.outreach_recipient_send_commit(
  p_organization_id     uuid,
  p_channel             text,
  p_action_id           uuid,
  p_recipient_keys      text[],
  p_message_hash        text,
  p_source              text,
  p_decision            text,
  p_code                text,
  p_seen_action_ids     uuid[],
  p_release_action_ids  uuid[],
  p_lookback_seconds    integer
) RETURNS TABLE (
  outcome            text,
  conflict_action_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $fn$
DECLARE
  v_keys     text[];
  v_key      text;
  v_conflict uuid;
BEGIN
  IF p_organization_id IS NULL OR p_action_id IS NULL
     OR p_channel IS NULL OR p_channel !~ '^[a-z_]{2,32}$'
     OR p_recipient_keys IS NULL OR cardinality(p_recipient_keys) NOT BETWEEN 1 AND 64
     -- review F110-1: each element on its own (a NULL element or a comma inside one never passes)
     OR EXISTS (SELECT 1 FROM unnest(p_recipient_keys) AS k WHERE k IS NULL OR k !~ '^[0-9a-f]{64}$')
     OR p_message_hash IS NULL OR p_message_hash !~ '^[0-9a-f]{64}$'
     OR p_source IS NULL OR p_source NOT IN ('manual', 'bulk', 'auto', 'scheduler', 'extension_handout', 'unknown')
     OR p_decision IS NULL OR p_decision NOT IN ('allowed', 'refused')
     OR p_code IS NULL OR p_code !~ '^[A-Z][A-Z_]{2,63}$'
     OR p_lookback_seconds IS NULL OR p_lookback_seconds NOT BETWEEN 3600 AND 7776000 THEN
    RAISE EXCEPTION 'outreach_recipient_send_commit: invalid arguments' USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(DISTINCT k ORDER BY k) INTO v_keys FROM unnest(p_recipient_keys) AS k;

  -- serialise every decision for any identity of this person (sorted: two callers with overlapping keys lock in
  -- the same order and cannot deadlock); held until this transaction ends
  FOREACH v_key IN ARRAY v_keys LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('outreach_recipient_send:' || p_organization_id::text || ':' || p_channel || ':' || v_key, 0));
  END LOOP;

  -- reservations whose action the caller proved unsent (terminal, classifier confirmed_not_sent) stop counting
  IF p_release_action_ids IS NOT NULL AND cardinality(p_release_action_ids) > 0 THEN
    UPDATE public.outreach_recipient_sends s
       SET released_at = now(), release_reason = 'action_not_sent'
     WHERE s.organization_id = p_organization_id
       AND s.decision = 'allowed' AND s.released_at IS NULL
       AND s.action_id = ANY (p_release_action_ids)
       AND s.action_id <> p_action_id;
  END IF;

  IF p_decision = 'refused' THEN
    INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code)
    VALUES (p_organization_id, p_channel, p_action_id, v_keys, p_message_hash, p_source, 'refused', p_code);
    RETURN QUERY SELECT 'refusal_recorded'::text, NULL::uuid;
    RETURN;
  END IF;

  -- the same action again (executor then hand-out, a chain step, a re-poll): the same send, never a second one
  IF EXISTS (SELECT 1 FROM public.outreach_recipient_sends s
              WHERE s.organization_id = p_organization_id AND s.action_id = p_action_id
                AND s.decision = 'allowed' AND s.released_at IS NULL) THEN
    RETURN QUERY SELECT 'already_reserved'::text, NULL::uuid;
    RETURN;
  END IF;

  -- a live reservation for this person that the caller's decision did not see: a concurrent send won
  SELECT s.action_id INTO v_conflict
    FROM public.outreach_recipient_sends s
   WHERE s.organization_id = p_organization_id AND s.channel = p_channel
     AND s.decision = 'allowed' AND s.released_at IS NULL
     AND s.recipient_keys && v_keys
     AND s.created_at > now() - make_interval(secs => p_lookback_seconds)
     AND s.action_id <> p_action_id
     AND NOT (s.action_id = ANY (coalesce(p_seen_action_ids, ARRAY[]::uuid[])))
   ORDER BY s.created_at DESC
   LIMIT 1;
  IF v_conflict IS NOT NULL THEN
    RETURN QUERY SELECT 'conflict'::text, v_conflict;
    RETURN;
  END IF;

  INSERT INTO public.outreach_recipient_sends (organization_id, channel, action_id, recipient_keys, message_hash, source, decision, code)
  VALUES (p_organization_id, p_channel, p_action_id, v_keys, p_message_hash, p_source, 'allowed', p_code);
  RETURN QUERY SELECT 'reserved'::text, NULL::uuid;
END
$fn$;

-- ----------------------------------------------------------------------------
-- grants (Supabase default privileges hand every new table/function to the client roles: revoke first)
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.outreach_recipient_sends FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.outreach_recipient_policies FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.outreach_recipient_sends TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.outreach_recipient_policies TO service_role;

REVOKE ALL ON FUNCTION public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)
  TO service_role;

COMMENT ON FUNCTION public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer) IS
  'Outreach safeguard: release proven-unsent reservations, record a refusal, or reserve one send for a person under per-key advisory locks (conflict when an unseen live reservation exists; already_reserved for the same action). service_role only.';

-- ----------------------------------------------------------------------------
-- postconditions
-- ----------------------------------------------------------------------------
DO $verify$
DECLARE
  v_n int;
  r   text;
  p   text;
  t   text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.outreach_recipient_sends', 'public.outreach_recipient_policies'] LOOP
    IF to_regclass(t) IS NULL THEN RAISE EXCEPTION 'ORS postcondition: % is missing', t; END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = t::regclass) THEN
      RAISE EXCEPTION 'ORS postcondition: RLS must be enabled on %', t;
    END IF;
    SELECT count(*) INTO v_n FROM pg_policies WHERE schemaname = 'public' AND tablename = split_part(t, '.', 2);
    IF v_n <> 0 THEN RAISE EXCEPTION 'ORS postcondition: % must have no policy (found %)', t, v_n; END IF;
    -- client roles hold nothing (table or column level), PUBLIC holds nothing
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN CONTINUE; END IF;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, t, p) THEN RAISE EXCEPTION 'ORS postcondition: % must not hold % on %', r, p, t; END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, p) THEN RAISE EXCEPTION 'ORS postcondition: % holds a column-level % on %', r, p, t; END IF;
      END LOOP;
    END LOOP;
    SELECT count(*) INTO v_n FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
     WHERE c.oid = t::regclass AND a.grantee = 0;
    IF v_n <> 0 THEN RAISE EXCEPTION 'ORS postcondition: PUBLIC holds % privilege(s) on %', v_n, t; END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    -- ledger: read only (writes go through the function)
    IF NOT has_table_privilege('service_role', 'public.outreach_recipient_sends', 'SELECT') THEN
      RAISE EXCEPTION 'ORS postcondition: service_role must hold SELECT on outreach_recipient_sends';
    END IF;
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('service_role', 'public.outreach_recipient_sends', p) THEN
        RAISE EXCEPTION 'ORS postcondition: service_role must not hold % on outreach_recipient_sends', p;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege('service_role', 'public.outreach_recipient_sends', p) THEN
        RAISE EXCEPTION 'ORS postcondition: service_role holds a column-level % on outreach_recipient_sends', p;
      END IF;
    END LOOP;
    -- policy: read + insert + update, never delete
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF NOT has_table_privilege('service_role', 'public.outreach_recipient_policies', p) THEN
        RAISE EXCEPTION 'ORS postcondition: service_role must hold % on outreach_recipient_policies', p;
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('service_role', 'public.outreach_recipient_policies', p) THEN
        RAISE EXCEPTION 'ORS postcondition: service_role must not hold % on outreach_recipient_policies', p;
      END IF;
    END LOOP;
    -- review F110-3: column level, both ways - every policy column readable, insertable and updatable (the table
    -- grant), and no column-level REFERENCES
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      SELECT count(*) INTO v_n FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = 'outreach_recipient_policies'
         AND NOT has_column_privilege('service_role', 'public.outreach_recipient_policies', c.column_name, p);
      IF v_n <> 0 THEN
        RAISE EXCEPTION 'ORS postcondition: service_role lacks column-level % on % outreach_recipient_policies column(s)', p, v_n;
      END IF;
    END LOOP;
    IF has_any_column_privilege('service_role', 'public.outreach_recipient_policies', 'REFERENCES') THEN
      RAISE EXCEPTION 'ORS postcondition: service_role holds a column-level REFERENCES on outreach_recipient_policies';
    END IF;
    -- and the ledger: every column readable (read-only access is the whole grant)
    SELECT count(*) INTO v_n FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'outreach_recipient_sends'
       AND NOT has_column_privilege('service_role', 'public.outreach_recipient_sends', c.column_name, 'SELECT');
    IF v_n <> 0 THEN RAISE EXCEPTION 'ORS postcondition: service_role cannot read % outreach_recipient_sends column(s)', v_n; END IF;
    IF NOT has_function_privilege('service_role',
         'public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'ORS postcondition: service_role must hold EXECUTE on outreach_recipient_send_commit';
    END IF;
  END IF;

  -- MAINTAIN (PostgreSQL 17+) is a table privilege too - nobody but the owner holds it
  IF current_setting('server_version_num')::int >= 170000 THEN
    FOREACH t IN ARRAY ARRAY['public.outreach_recipient_sends', 'public.outreach_recipient_policies'] LOOP
      FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_table_privilege(r, t, 'MAINTAIN') THEN
          RAISE EXCEPTION 'ORS postcondition: % must not hold MAINTAIN on %', r, t;
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  -- function: SECURITY DEFINER, pinned search_path, no client / PUBLIC execute
  SELECT count(*) INTO v_n FROM pg_proc
   WHERE oid = 'public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)'::regprocedure
     AND prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp'];
  IF v_n <> 1 THEN RAISE EXCEPTION 'ORS postcondition: outreach_recipient_send_commit must be SECURITY DEFINER with a pinned search_path'; END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_function_privilege(r,
         'public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'ORS postcondition: % must not hold EXECUTE on outreach_recipient_send_commit', r;
    END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
   WHERE p2.oid = 'public.outreach_recipient_send_commit(uuid, text, uuid, text[], text, text, text, text, uuid[], uuid[], integer)'::regprocedure
     AND a.grantee = 0;
  IF v_n <> 0 THEN RAISE EXCEPTION 'ORS postcondition: PUBLIC holds EXECUTE on outreach_recipient_send_commit'; END IF;

  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'outreach_recipient_sends' AND indexname = 'uq_outreach_recipient_sends_live_action';
  IF v_n <> 1 THEN RAISE EXCEPTION 'ORS postcondition: the live-reservation unique index is missing'; END IF;
END
$verify$;

COMMIT;
