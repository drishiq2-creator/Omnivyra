-- ============================================================================
-- 2027XXXX  engagement_thread_seen  (Engagement redesign, owner queue rules 2026-12-07; LOCAL ONLY.
--           PLACEHOLDER VERSION: the Control Tower assigns the final version; registering, pushing and applying need
--           SEPARATE owner approval)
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
--  - thread_id references engagement_threads(id) ON DELETE CASCADE (a deleted thread takes its seen rows with it).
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
  IF to_regclass('public.engagement_threads') IS NULL THEN
    RAISE EXCEPTION 'ETS preflight: public.engagement_threads missing';
  END IF;
END $$;

CREATE TABLE public.engagement_thread_seen (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     uuid        NOT NULL,
  thread_id           uuid        NOT NULL REFERENCES public.engagement_threads(id) ON DELETE CASCADE,
  -- 'id:<engagement_messages.id>' or, when the thread has no latest message id, 'time:<latest message time>'
  latest_message_key  text        NOT NULL CONSTRAINT ets_key_chk CHECK (length(latest_message_key) BETWEEN 4 AND 300),
  queue_kind          text        NOT NULL CONSTRAINT ets_kind_chk CHECK (queue_kind IN ('message', 'reaction')),
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  first_seen_by       uuid        NOT NULL
);
CREATE UNIQUE INDEX ets_one_per_latest_message
  ON public.engagement_thread_seen (organization_id, thread_id, latest_message_key);

ALTER TABLE public.engagement_thread_seen ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.engagement_thread_seen FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.engagement_thread_seen TO service_role;

-- postconditions (both directions)
DO $$
DECLARE r text; p text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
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
  FOREACH p IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('service_role', 'public.engagement_thread_seen', p) THEN
      RAISE EXCEPTION 'ETS postcondition: service_role has % (first_seen_at must be write-once)', p;
    END IF;
  END LOOP;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.engagement_thread_seen'::regclass) THEN
    RAISE EXCEPTION 'ETS postcondition: RLS is not enabled';
  END IF;
END $$;

COMMIT;
