-- Rollback for 20270316000070_engagement_thread_seen.sql (local; never applied).
-- Dropping the table is fail-safe for the queue: with no seen rows every thread is "not seen", so skipped messages and
-- seen reactions are SHOWN again (nothing is hidden). The seen history is lost; that is the only cost.
-- N-4: this DROPS EVERY SEEN ROW WITHOUT ANY ACKNOWLEDGEMENT OR ROW-COUNT CHECK. Run it only when losing the seen
-- history is accepted (export the rows first if they are needed).
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF to_regclass('public.engagement_thread_seen') IS NULL THEN
    RAISE EXCEPTION 'ETS rollback: table absent - nothing to roll back';
  END IF;
END $$;
DROP TABLE public.engagement_thread_seen;
DO $$
BEGIN
  IF to_regclass('public.engagement_thread_seen') IS NOT NULL THEN
    RAISE EXCEPTION 'ETS rollback postcondition failed';
  END IF;
END $$;
COMMIT;
