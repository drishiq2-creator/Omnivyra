# RPA tenant session store — activation prerequisites

Status (2026-11-28): the D2 encrypted session store (`backend/services/rpaWorker/rpaSessionStore.ts`,
migration `20270315000010_rpa_tenant_session_store.sql`) is in the tree, but **RPA browser
automation can't run**. `RPA_LOGIN_DISABLED` (owner decision #17) is `true` and stays that way
until every item below is done and the owner signs it off. No item may be skipped.

The sources are the Workstream 2 commits (22f378f5d, fb993645d) and the second independent review
(review2 S3-1..S3-10).

## What happens today

- Every RPA task is refused before a browser starts, with `RPA_SESSION_ACCOUNT_UNBOUND`.
  Nothing sets `RpaTask.provider_account_id` yet. The refusal shows up in three places:
  - the task result's `error`;
  - a `[rpaPlaywrightRunner] RPA_SESSION_ACCOUNT_UNBOUND` warning in the log;
  - the `system_health_metrics` row `component='rpa_worker'`, `metric_name='rpa_session_account_unbound'`.

  This is a different code from `RPA_NO_SESSION`, which means the account is named but no usable
  stored session exists (review2 S3-3).
- `/api/rpa/auth/start`, `/save-session` and `/complete` all answer 410 `RPA_DISABLED`.

## Prerequisites (all required)

1. **Server-side provider-account verification.** `/api/rpa/auth/save-session` and `/complete`
   take `provider_account_id` from the client. Before login is re-enabled, the server must work
   out which account is actually logged in from the captured session (for example the platform's
   own "who am I" for that session) and refuse a mismatch.
   - Until then the store refuses, fail closed (review2 S3-4, `rpaSessionBinding.ts` plus the
     partial unique index `uq_rpa_sessions_bound_account`):
     - binding an account that another organization holds;
     - overwriting another user's binding unless the caller is `COMPANY_ADMIN` or `SUPER_ADMIN`.
   - These checks don't replace the verification.
2. **Wire `RpaTask.provider_account_id`.** Every producer of an `RpaTask` needs a server-side,
   verified mapping from (organization, platform, acting user) to the provider account. That
   covers the executor's RPA path, the RPA retry queue and any manual RPA path. The runner never
   picks an account on its own. Until this is done every task fails `RPA_SESSION_ACCOUNT_UNBOUND`
   (review2 S3-3).
3. **Apply migration 20270315000010.** This is its own owner ask. It is not applied anywhere and
   is edited in place until it is.
   - Before applying, replay it on a throwaway database and run
     `backend/tests/realschema/rpa_session_store_s3_2.test.ts`.
   - After applying, run `VACUUM (VERBOSE OFF) public.rpa_sessions;`. The superseded plaintext
     tuples stay in the heap until a vacuum, and a vacuum can't run inside the migration's
     transaction.
   - Plaintext in backups, PITR and WAL only goes away when their retention runs out. Record that
     date.
4. **Encryption key ring in both runtimes.** `ENCRYPTION_KEY` (and `ENCRYPTION_KEY_PREVIOUS`
   during a rotation) must be the same in the web runtime, which saves sessions, and the worker
   runtime, which restores them. Otherwise every restore is `undecryptable` and the account gets
   `reauth_required`. A missing key ring makes a save throw before anything is written.
5. **Deploy the sealing code to both runtimes before reverting #17.** The re-enable is a code
   change to `rpaLoginBlock.ts`; there is deliberately no environment flag. Any older build reads
   active envelopes as opaque jsonb and must not be redeployed while login is enabled. This also
   applies after a rollback of 20270315000010.
6. **Purge legacy plaintext session files.** Run
   `node -r ts-node/register scripts/purge-legacy-rpa-session-files.ts`, first as a dry run and
   then with `--apply`. Run it on every host or volume that ever ran the RPA auth routes or the
   worker with a local tmp directory (`$RPA_SESSION_DIR` or `tmp/rpa-sessions`).
7. **Organizations log in again.** The migration scrubs every pre-existing row to a content-free
   marker:
   - `legacy_plaintext`;
   - `account_unbound` (a v1 envelope sealed before sessions were bound to an account).

   Nothing is decrypted, copied or migrated. Platform health shows `reauth_required` for these
   rows, and `unknown` when the store can't be read (review2 S3-7).
8. **Rollback readiness.** `rollbacks/rpa_tenant_session_store_rollback.sql` covers structure only.
   - It first deletes markers that are provably content-free and share an (organization,
     platform) pair with another row (review2 S3-1).
   - It refuses while a pair still holds more than one envelope. In that case revoke the extra
     accounts with `rpaSessionStore.revokeRpaSession`, then run it again.
   - It never re-grants client privileges and doesn't undo the scrub.
9. **Live-provider checks are owner-run.** No test in this repository logs in to a real platform.
   The first real login and RPA task after activation are run by the owner and checked in
   Production.

## Out of scope for activation

- The worker's login-wall wipe is fenced on the row version it restored (review2 S3-5).
- Store audits set `company_id` only for an organization that is a `companies` row (review2 S3-6).

Both are already in the tree and need no further action.
