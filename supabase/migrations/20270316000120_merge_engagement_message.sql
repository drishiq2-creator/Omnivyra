-- ============================================================================
-- 20270316000120  merge_engagement_message  (native-post engagement, design v2.5 §2 G3; LOCAL ONLY.
--                 Version assigned by the Control Tower (scripts/migrations/version-reservations.json); pushing and
--                 applying need SEPARATE owner approval)
--
-- ONE writer for engagement_messages rows that come from platform ingestion. The scheduled poll
-- (syncFromPostComments), community sync, X ingestion, the extension and (later) the native poll and webhooks all
-- reach engagement_messages through engagementNormalizationService.insertMessage / mergeMessage, which calls this
-- function. Before it, insertMessage was a PostgREST upsert that SET every column it sent, so a second writer of the
-- same message erased the first one's facts: post_comment_id / author / parent links became NULL, like_count and
-- reply_count became 0 when the second writer did not know them, and raw_payload was REPLACED (keys written by
-- backfill-self-signals or another path were lost).
--
-- public.merge_engagement_message(p jsonb) RETURNS TABLE(id uuid, thread_id uuid):
--   ONE INSERT .. ON CONFLICT (thread_id, platform_message_id) DO UPDATE (atomic per row), per column:
--   - links, first non-null wins (never nulled): post_comment_id, author_id, parent_message_id, platform_parent_id,
--     platform_created_at = COALESCE(stored, given);
--   - content = COALESCE(NULLIF(given, ''), stored): edits update, a blank never erases;
--   - like_count / reply_count = COALESCE(given, stored): an absent / JSON-null count means "unknown" and never
--     overwrites a stored count. A NEW row with an unknown count stores 0 (the column default; what readers expect);
--   - direction: a NEW row gets the given direction, else 'incoming' ('inbound' for WhatsApp, which keeps its own
--     inbound/outbound vocabulary). An existing 'outgoing' / 'outbound' row is never downgraded. Otherwise the given
--     direction wins; with none given, a non-WhatsApp row still at the legacy column default 'inbound' is normalised
--     to 'incoming' (E-10, previously a second UPDATE after the upsert; now inside the same statement);
--   - actor_type: an existing 'company' row is never downgraded; otherwise COALESCE(given, stored);
--   - raw_payload = COALESCE(stored, '{}') || COALESCE(given, '{}') (a legacy NULL payload does not swallow the
--     merge); a given payload must be a JSON object;
--   - source_id, sentiment_score = COALESCE(given, stored); message_type = COALESCE(given, stored).
--   Columns not named above (status, sync_*, scraped_at, ...) are never written by this function.
--   ENG-004: a unique_violation on idx_engagement_messages_org_platform_message_unique (the same message already
--   stored under ANOTHER thread of the same tenant) is caught. The tenant is derived from p.thread_id's thread (never
--   from the caller); that existing row gets the SAME column rules in one UPDATE and the function returns ITS
--   (id, thread_id) - callers must use the returned thread_id downstream. If that row vanished between the conflict and
--   the lookup, the insert is retried ONCE; then MERGE_ENGAGEMENT_MESSAGE_RACE (SQLSTATE 40001) is raised. Never NULL.
--
-- SECURITY INVOKER, search_path pinned. REVOKE ALL FROM PUBLIC, anon, authenticated, authenticator, service_role, then
-- GRANT EXECUTE TO service_role only; postconditions both ways (has_function_privilege + exact proacl).
-- Additive only: one new function. No table, column, index, constraint, trigger or grant on a table is changed.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE v_missing text;
BEGIN
  IF to_regprocedure('public.merge_engagement_message(jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'MEM preflight: public.merge_engagement_message(jsonb) already exists - refusing to re-apply';
  END IF;
  IF to_regclass('public.engagement_messages') IS NULL OR to_regclass('public.engagement_threads') IS NULL THEN
    RAISE EXCEPTION 'MEM preflight: public.engagement_messages / public.engagement_threads missing';
  END IF;
  SELECT string_agg(c, ', ') INTO v_missing
    FROM unnest(ARRAY['thread_id', 'source_id', 'author_id', 'platform', 'platform_message_id', 'message_type',
                      'parent_message_id', 'platform_parent_id', 'content', 'raw_payload', 'like_count', 'reply_count',
                      'sentiment_score', 'platform_created_at', 'post_comment_id', 'direction', 'actor_type',
                      'organization_id']) AS c
   WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = 'public.engagement_messages'::regclass AND a.attname = c
                        AND a.attnum > 0 AND NOT a.attisdropped);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'MEM preflight: engagement_messages lacks column(s) %', v_missing;
  END IF;
  -- The ON CONFLICT arbiter: a valid, NON-partial unique index on exactly (thread_id, platform_message_id).
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
     WHERE i.indrelid = 'public.engagement_messages'::regclass
       AND i.indisunique AND i.indisvalid AND i.indisready AND i.indexprs IS NULL AND i.indpred IS NULL
       AND i.indnkeyatts = 2
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) = ARRAY['thread_id', 'platform_message_id']
  ) THEN
    RAISE EXCEPTION 'MEM preflight: no valid non-partial unique index on engagement_messages (thread_id, platform_message_id)';
  END IF;
  -- ENG-004-CLOSE: the tenant-scoped identity index whose violation the function handles by NAME.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
     WHERE i.indexrelid = to_regclass('public.idx_engagement_messages_org_platform_message_unique')
       AND i.indrelid = 'public.engagement_messages'::regclass AND i.indisunique AND i.indisvalid
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
           = ARRAY['organization_id', 'platform', 'platform_message_id']
  ) THEN
    RAISE EXCEPTION 'MEM preflight: idx_engagement_messages_org_platform_message_unique missing or not (organization_id, platform, platform_message_id) - apply ENG-004-CLOSE (20261221000001) first';
  END IF;
  -- ENG-004: the trigger that derives a message's tenant from its thread (the function never states organization_id).
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.engagement_messages'::regclass
                    AND tgname = 'engagement_messages_tenant_matches_thread' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'MEM preflight: trigger engagement_messages_tenant_matches_thread missing - apply ENG-004 (20261221000000) first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'MEM preflight: role service_role missing';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.merge_engagement_message(p jsonb)
RETURNS TABLE (id uuid, thread_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_thread      uuid := NULLIF(p->>'thread_id', '')::uuid;
  v_platform    text := NULLIF(p->>'platform', '');
  v_pmid        text := NULLIF(p->>'platform_message_id', '');
  v_payload     jsonb := NULLIF(p->'raw_payload', 'null'::jsonb);
  v_content     text := p->>'content';
  v_direction   text := NULLIF(p->>'direction', '');
  v_actor       text := NULLIF(p->>'actor_type', '');
  v_like        integer := (NULLIF(p->>'like_count', ''))::integer;
  v_reply       integer := (NULLIF(p->>'reply_count', ''))::integer;
  v_source      uuid := NULLIF(p->>'source_id', '')::uuid;
  v_author      uuid := NULLIF(p->>'author_id', '')::uuid;
  v_parent      uuid := NULLIF(p->>'parent_message_id', '')::uuid;
  v_pparent     text := NULLIF(p->>'platform_parent_id', '');
  v_post_cmt    uuid := NULLIF(p->>'post_comment_id', '')::uuid;
  v_created     timestamptz := NULLIF(p->>'platform_created_at', '')::timestamptz;
  v_sentiment   numeric := NULLIF(p->>'sentiment_score', '')::numeric;
  v_mtype       text := NULLIF(p->>'message_type', '');
  v_org         uuid;
  v_id          uuid;
  v_tid         uuid;
  v_constraint  text;
  v_attempt     integer := 0;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'merge_engagement_message: p must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_thread IS NULL OR v_platform IS NULL OR v_pmid IS NULL THEN
    RAISE EXCEPTION 'merge_engagement_message: thread_id, platform and platform_message_id are required' USING ERRCODE = '22023';
  END IF;
  IF v_payload IS NOT NULL AND jsonb_typeof(v_payload) <> 'object' THEN
    RAISE EXCEPTION 'merge_engagement_message: raw_payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    BEGIN
      INSERT INTO public.engagement_messages AS m
        (thread_id, source_id, author_id, platform, platform_message_id, message_type, parent_message_id,
         platform_parent_id, content, raw_payload, like_count, reply_count, sentiment_score, platform_created_at,
         post_comment_id, direction, actor_type)
      VALUES
        (v_thread, v_source, v_author, v_platform, v_pmid, COALESCE(v_mtype, 'comment'), v_parent,
         v_pparent, COALESCE(v_content, ''), v_payload, COALESCE(v_like, 0), COALESCE(v_reply, 0), v_sentiment, v_created,
         v_post_cmt, COALESCE(v_direction, CASE WHEN v_platform = 'whatsapp' THEN 'inbound' ELSE 'incoming' END), v_actor)
      ON CONFLICT (thread_id, platform_message_id) DO UPDATE SET
        post_comment_id     = COALESCE(m.post_comment_id, v_post_cmt),
        author_id           = COALESCE(m.author_id, v_author),
        parent_message_id   = COALESCE(m.parent_message_id, v_parent),
        platform_parent_id  = COALESCE(m.platform_parent_id, v_pparent),
        platform_created_at = COALESCE(m.platform_created_at, v_created),
        content             = COALESCE(NULLIF(v_content, ''), m.content),
        like_count          = COALESCE(v_like, m.like_count),
        reply_count         = COALESCE(v_reply, m.reply_count),
        direction           = CASE
                                WHEN m.direction IN ('outgoing', 'outbound') THEN m.direction
                                WHEN v_direction IS NOT NULL THEN v_direction
                                WHEN m.direction = 'inbound' AND m.platform <> 'whatsapp' THEN 'incoming'
                                ELSE m.direction
                              END,
        actor_type          = CASE WHEN m.actor_type = 'company' THEN 'company' ELSE COALESCE(v_actor, m.actor_type) END,
        raw_payload         = COALESCE(m.raw_payload, '{}'::jsonb) || COALESCE(v_payload, '{}'::jsonb),
        source_id           = COALESCE(v_source, m.source_id),
        sentiment_score     = COALESCE(v_sentiment, m.sentiment_score),
        message_type        = COALESCE(v_mtype, m.message_type)
      RETURNING m.id, m.thread_id INTO v_id, v_tid;

      id := v_id; thread_id := v_tid;
      RETURN NEXT;
      RETURN;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'idx_engagement_messages_org_platform_message_unique' THEN
        RAISE;
      END IF;
    END;

    -- ENG-004: the same (tenant, platform, platform_message_id) is stored under another thread of this tenant.
    SELECT t.organization_id INTO v_org FROM public.engagement_threads t WHERE t.id = v_thread;
    UPDATE public.engagement_messages AS m SET
        post_comment_id     = COALESCE(m.post_comment_id, v_post_cmt),
        author_id           = COALESCE(m.author_id, v_author),
        parent_message_id   = COALESCE(m.parent_message_id, v_parent),
        platform_parent_id  = COALESCE(m.platform_parent_id, v_pparent),
        platform_created_at = COALESCE(m.platform_created_at, v_created),
        content             = COALESCE(NULLIF(v_content, ''), m.content),
        like_count          = COALESCE(v_like, m.like_count),
        reply_count         = COALESCE(v_reply, m.reply_count),
        direction           = CASE
                                WHEN m.direction IN ('outgoing', 'outbound') THEN m.direction
                                WHEN v_direction IS NOT NULL THEN v_direction
                                WHEN m.direction = 'inbound' AND m.platform <> 'whatsapp' THEN 'incoming'
                                ELSE m.direction
                              END,
        actor_type          = CASE WHEN m.actor_type = 'company' THEN 'company' ELSE COALESCE(v_actor, m.actor_type) END,
        raw_payload         = COALESCE(m.raw_payload, '{}'::jsonb) || COALESCE(v_payload, '{}'::jsonb),
        source_id           = COALESCE(v_source, m.source_id),
        sentiment_score     = COALESCE(v_sentiment, m.sentiment_score),
        message_type        = COALESCE(v_mtype, m.message_type)
     WHERE m.organization_id = v_org
       AND m.platform = v_platform
       AND m.platform_message_id = v_pmid
    RETURNING m.id, m.thread_id INTO v_id, v_tid;

    IF v_id IS NOT NULL THEN
      id := v_id; thread_id := v_tid;
      RETURN NEXT;
      RETURN;
    END IF;
    IF v_attempt >= 2 THEN
      RAISE EXCEPTION 'MERGE_ENGAGEMENT_MESSAGE_RACE: message % (platform %) conflicted on the tenant identity index but no row was found, twice', v_pmid, v_platform
        USING ERRCODE = '40001';
    END IF;
  END LOOP;
END
$fn$;

COMMENT ON FUNCTION public.merge_engagement_message(jsonb) IS
  'Native-post engagement (design v2.5 §2 G3): THE merge writer for ingested engagement_messages rows. Links never '
  'nulled, unknown counts never overwrite, raw_payload merged by key, outgoing/company never downgraded; ENG-004 '
  'cross-thread conflicts merge into the existing row of the same tenant (its thread_id is returned). service_role only.';

REVOKE ALL ON FUNCTION public.merge_engagement_message(jsonb) FROM PUBLIC, anon, authenticated, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    REVOKE ALL ON FUNCTION public.merge_engagement_message(jsonb) FROM authenticator;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.merge_engagement_message(jsonb) TO service_role;

-- postconditions (both directions). Supabase default privileges grant EXECUTE on new public functions to anon,
-- authenticated and service_role; the REVOKE above must have removed them. Checked two ways:
--   1. has_function_privilege for PUBLIC-reachable roles (anon, authenticated, authenticator) = false, service_role = true;
--   2. the proacl itself: apart from the owner, exactly {service_role EXECUTE}.
DO $$
DECLARE r text; v_extra text; v_missing text; v_fn oid := 'public.merge_engagement_message(jsonb)'::regprocedure;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'authenticator'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_function_privilege(r, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'MEM postcondition: % can EXECUTE merge_engagement_message', r;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'MEM postcondition: service_role cannot EXECUTE merge_engagement_message';
  END IF;

  WITH acl AS (
    SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type
      FROM pg_proc f, aclexplode(f.proacl) a
     WHERE f.oid = v_fn AND a.grantee <> f.proowner
  ), want(grantee, privilege_type) AS (VALUES ('service_role', 'EXECUTE'))
  SELECT (SELECT string_agg(grantee || ':' || privilege_type, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
         (SELECT string_agg(grantee || ':' || privilege_type, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
    INTO v_extra, v_missing;
  IF (SELECT proacl FROM pg_proc WHERE oid = v_fn) IS NULL THEN
    RAISE EXCEPTION 'MEM postcondition: proacl is NULL (default PUBLIC EXECUTE still applies)';
  END IF;
  IF v_extra IS NOT NULL THEN
    RAISE EXCEPTION 'MEM postcondition: unexpected grants in proacl: %', v_extra;
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'MEM postcondition: missing grants in proacl: %', v_missing;
  END IF;

  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn) THEN
    RAISE EXCEPTION 'MEM postcondition: merge_engagement_message must be SECURITY INVOKER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_fn
                    AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'MEM postcondition: merge_engagement_message search_path is not pinned to public, pg_temp';
  END IF;
END $$;

COMMIT;
