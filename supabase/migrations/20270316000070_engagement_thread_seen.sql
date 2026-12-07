-- ============================================================================
-- 20270316000070  engagement_thread_seen  (Engagement redesign, owner queue rules 2026-12-07; LOCAL ONLY.
--                 Version assigned by the Control Tower (scripts/migrations/version-reservations.json); pushing and
--                 applying need SEPARATE owner approval)
--
-- Company-wide "seen" for the /engagement queues. A Messages / Reactions thread counts as seen the first time it is
-- displayed to a COMPANY ADMIN on /engagement. One row per (company, thread, latest message): a new message from the
-- other party is a new latest_message_key, so it is shown again and its 2-day clock restarts.
--   - skipped message (seen, not replied): stays in the queue 2 days from first_seen_at, then drops out;
--   - seen reaction (not responded): not shown again in any later view.
-- The rules live in lib/engagement/queueRules.ts (hiddenBySeen); the only writer/reader is
-- pages/api/engagement/thread-seen.ts (service_role), which records only for an active COMPANY_ADMIN of the company,
-- and treats an absent table / read error as "not seen" (shown).
--
--  - write-once: service_role gets SELECT + INSERT only (INSERT .. ON CONFLICT DO NOTHING); no UPDATE, no DELETE, so
--    first_seen_at can never move;
--  - RLS on, no policies: anon / authenticated have nothing;
--  - G N-2: (thread_id, organization_id) references engagement_threads(id, organization_id) ON DELETE CASCADE
--    (constraint ets_thread_org_fkey; it REPLACES a single-column thread FK): a seen row can only carry its own
--    thread's company, and a deleted thread takes its seen rows with it. It needs ENG-004's
--    engagement_threads_id_org_unique (20261221000000), checked by the preflight. The server's code check stays.
-- Additive only: a new table; no existing table, column, constraint or grant is changed.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.engagement_thread_seen') IS NOT NULL THEN
    RAISE EXCEPTION 'ETS preflight: public.engagement_thread_seen already exists - refusing to re-apply';
  END IF;
  -- G B-1: with IF NOT EXISTS alone, a pre-existing relation of this name would silently leave the table with NO
  -- unique index, and every ON CONFLICT write would then error. Refuse instead.
  IF to_regclass('public.ets_one_per_latest_message') IS NOT NULL THEN
    RAISE EXCEPTION 'ETS preflight: a relation named public.ets_one_per_latest_message already exists - refusing';
  END IF;
  IF to_regclass('public.engagement_threads') IS NULL THEN
    RAISE EXCEPTION 'ETS preflight: public.engagement_threads missing';
  END IF;
  -- G N-2: the composite FK target. ENG-004's UNIQUE (id, organization_id) must be there: valid, unique, exactly
  -- (id, organization_id) in that order, no expressions, no predicate, on engagement_threads.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_index i
     WHERE i.indexrelid = to_regclass('public.engagement_threads_id_org_unique')
       AND i.indrelid = 'public.engagement_threads'::regclass
       AND i.indisunique AND i.indisvalid AND i.indisready
       AND i.indexprs IS NULL AND i.indpred IS NULL
       AND i.indnkeyatts = 2
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) = ARRAY['id', 'organization_id']
  ) THEN
    RAISE EXCEPTION 'ETS preflight: public.engagement_threads_id_org_unique is missing, invalid, not unique or not exactly (id, organization_id) - apply ENG-004 (20261221000000) first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.engagement_thread_seen (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     uuid        NOT NULL,
  thread_id           uuid        NOT NULL,
  -- 'id:<engagement_messages.id>' or, when the thread has no latest message id, 'time:<latest message time>'
  latest_message_key  text        NOT NULL CONSTRAINT ets_key_chk CHECK (length(latest_message_key) BETWEEN 4 AND 300),
  queue_kind          text        NOT NULL CONSTRAINT ets_kind_chk CHECK (queue_kind IN ('message', 'reaction')),
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  first_seen_by       uuid        NOT NULL,
  CONSTRAINT ets_thread_org_fkey FOREIGN KEY (thread_id, organization_id)
    REFERENCES public.engagement_threads (id, organization_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ets_one_per_latest_message
  ON public.engagement_thread_seen (organization_id, thread_id, latest_message_key);

ALTER TABLE public.engagement_thread_seen ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.engagement_thread_seen FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.engagement_thread_seen TO service_role;

-- postconditions (both directions). Supabase default privileges may auto-grant ALL on new public tables to anon,
-- authenticated and service_role; the REVOKE above must have removed them. Checked two ways:
--   1. has_table_privilege for PUBLIC, anon, authenticated, service_role x every table privilege;
--   2. the relacl itself: apart from the owner, exactly {service_role SELECT, service_role INSERT}.
DO $$
DECLARE r text; p text; v_extra text; v_missing text; v_privs text[]; v_denied text[];
BEGIN
  v_privs := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  v_denied := ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  -- N-5: MAINTAIN exists from PostgreSQL 17
  IF current_setting('server_version_num')::int >= 170000 THEN
    v_privs := array_append(v_privs, 'MAINTAIN');
    v_denied := array_append(v_denied, 'MAINTAIN');
  END IF;
  FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated'] LOOP
    FOREACH p IN ARRAY v_privs LOOP
      IF has_table_privilege(r, 'public.engagement_thread_seen', p) THEN
        RAISE EXCEPTION 'ETS postcondition: % has % on engagement_thread_seen', r, p;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
    IF NOT has_table_privilege('service_role', 'public.engagement_thread_seen', p) THEN
      RAISE EXCEPTION 'ETS postcondition: service_role lacks %', p;
    END IF;
  END LOOP;
  FOREACH p IN ARRAY v_denied LOOP
    IF has_table_privilege('service_role', 'public.engagement_thread_seen', p) THEN
      RAISE EXCEPTION 'ETS postcondition: service_role has % (only SELECT + INSERT; first_seen_at is write-once)', p;
    END IF;
  END LOOP;

  WITH acl AS (
    SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'public.engagement_thread_seen'::regclass
       AND a.grantee <> c.relowner
  ), want(grantee, privilege_type) AS (
    VALUES ('service_role', 'SELECT'), ('service_role', 'INSERT')
  )
  SELECT (SELECT string_agg(grantee || ':' || privilege_type, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
         (SELECT string_agg(grantee || ':' || privilege_type, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
    INTO v_extra, v_missing;
  IF v_extra IS NOT NULL THEN
    RAISE EXCEPTION 'ETS postcondition: unexpected grants in relacl: %', v_extra;
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'ETS postcondition: missing grants in relacl: %', v_missing;
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.engagement_thread_seen'::regclass) THEN
    RAISE EXCEPTION 'ETS postcondition: RLS is not enabled';
  END IF;

  -- G B-1: the ON CONFLICT target must exist as THIS unique index on THIS table, with exactly this definition:
  --   CREATE UNIQUE INDEX ets_one_per_latest_message ON public.engagement_thread_seen USING btree (organization_id, thread_id, latest_message_key)
  -- (pg_get_indexdef schema-qualifies the table regardless of search_path; md5 eb39ff69a63e45182b4aff1e1c18b5ae)
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
     WHERE i.indexrelid = to_regclass('public.ets_one_per_latest_message')
       AND i.indrelid = 'public.engagement_thread_seen'::regclass
       AND i.indisunique
       AND md5(pg_get_indexdef(i.indexrelid)) = 'eb39ff69a63e45182b4aff1e1c18b5ae'
  ) THEN
    RAISE EXCEPTION 'ETS postcondition: unique index ets_one_per_latest_message on engagement_thread_seen is missing or has the wrong definition';
  END IF;

  -- G N-2: the composite FK exists, is validated, cascades on delete, and has exactly this definition. search_path is
  -- pinned for the rest of this transaction so pg_get_constraintdef schema-qualifies the referenced table.
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conname = 'ets_thread_org_fkey'
       AND c.conrelid = 'public.engagement_thread_seen'::regclass
       AND c.confrelid = 'public.engagement_threads'::regclass
       AND c.contype = 'f' AND c.convalidated
       AND c.confdeltype = 'c'
       AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (thread_id, organization_id) REFERENCES public.engagement_threads(id, organization_id) ON DELETE CASCADE'
  ) THEN
    RAISE EXCEPTION 'ETS postcondition: ets_thread_org_fkey is missing or not FOREIGN KEY (thread_id, organization_id) REFERENCES public.engagement_threads(id, organization_id) ON DELETE CASCADE';
  END IF;
  -- no other FK to engagement_threads (the single-column one is replaced, not kept)
  IF (SELECT count(*) FROM pg_constraint c
       WHERE c.conrelid = 'public.engagement_thread_seen'::regclass AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'ETS postcondition: engagement_thread_seen must have exactly one foreign key (ets_thread_org_fkey)';
  END IF;
END $$;

COMMIT;
