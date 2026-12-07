# RPA tenant session store — activation prerequisites

Status (2026-11-28): the D2 encrypted session store (`backend/services/rpaWorker/rpaSessionStore.ts`,
migration `20270315000010_rpa_tenant_session_store.sql`) is in the tree, but **RPA browser
automation can't run**. `RPA_LOGIN_DISABLED` (owner decision #17) is `true` and stays that way
until every item below is done and the owner signs it off. No item may be skipped.

The sources are the Workstream 2 commits (22f378f5d, fb993645d) and the second independent review
(review2 S3-1..S3-10).

Workstream B (2026-11-28, local branch `wsB/playwright-completion-20261128`, not pushed) did parts of items 1 and 2
and added items 10 to 13. Each item now says what is **done in code**, what is **still open**, and what can only be
proven **with a real login** (owner-run). An interface that exists is not a working path. Nothing below is
operational while `RPA_LOGIN_DISABLED` is true.

## What happens today

- C11 (2026-12-07, local branch feat/salesnav-server-login-20261207): `RPA_LOGIN_DISABLED` stays true for the three
  SESSION HAND-OVER routes, which answer 410 forever (owner). The one login path is the Sales Navigator server-browser
  sign-in (`browserSecurity/remoteLoginSession.ts`, transport `backend/workers/remoteLoginGateway.ts`, default OFF).
  `SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED` is false: the Control Plane's Playwright eligibility
  (`rpaWorker/tenantSessionEligibility.ts`) accepts ONLY a session sealed with purpose `salesnav_read`, which only the
  server sign-in seals. An unscoped (legacy) or action-purpose session answers `session_invalid/purpose_mismatch`.
- Workstream B: a task's provider account is now resolved server-side (item 2). An RPA task whose acting user has
  no binding is still refused before a browser starts, with `RPA_SESSION_ACCOUNT_UNBOUND`. The refusal shows up in
  three places:
  - the task result's `error`;
  - a `[rpaPlaywrightRunner] RPA_SESSION_ACCOUNT_UNBOUND` warning in the log;
  - the `system_health_metrics` row `component='rpa_worker'`, `metric_name='rpa_session_account_unbound'`.

  This is a different code from `RPA_NO_SESSION`, which means the account is named but no usable
  stored session exists (review2 S3-3).
- `/api/rpa/auth/start`, `/save-session` and `/complete` all answer 410 `RPA_DISABLED`.

## Prerequisites (all required)

1. **Server-side provider-account verification.** `/api/rpa/auth/save-session` and `/complete`
   took `provider_account_id` from the client. Before login is re-enabled, the server must work
   out which account is actually logged in from the captured session (for example the platform's
   own "who am I" for that session) and refuse a mismatch.
   - **Done in code (Workstream B):**
     - *Routes* (`rpaWorker/rpaLoginAccount.ts`). For LinkedIn the account is the user's bound member, read
       through the binding port (`salesNav/memberBinding.ts`). A client claim naming another member is refused
       with 409 `RPA_LOGIN_ACCOUNT_CLAIM_MISMATCH`. No binding is 409; an unreadable binding is 503. The claim may
       be omitted. The routes no longer stamp `last_verified_at`, because saving verifies nothing.
     - *Worker* (`rpaWorker/rpaSessionIdentity.ts`, called by `rpaPlaywrightRunner` before any step). The page's
       logged-in member, read by THE reader's `readMemberUrn`, must equal the bound account:
       - mismatch: the session is wiped, fenced on the restored version (`reauth_required`, reason
         `account_mismatch`), and the task is refused `RPA_SESSION_ACCOUNT_MISMATCH`;
       - no readable identity: refused `RPA_SESSION_IDENTITY_UNREADABLE`, nothing wiped;
       - a platform without a probe: refused `RPA_SESSION_IDENTITY_UNVERIFIABLE`.
   - **Still open:**
     - facebook, instagram, twitter and reddit have no server-side account source and no identity probe. Their
       routes keep the client claim (unverified) and the worker refuses every restored session for them. Each
       needs a probe before it can run.
     - The capture itself is never opened at save time. The proof comes at first use, on the page.
     - The worker reads in the page's main world; the extension reads in an isolated world. A page that
       pre-defines the reader's globals is refused, and the globals are removed after each read. The page's own
       scripts can still tamper with DOM built-ins, and nothing on this path can prevent that.
     - **The reader is not in the worker image** (`Dockerfile.worker` copies only `dist/` and `templates/`), so in
       the image every LinkedIn identity check answers unreadable, which fails closed. One `COPY lib/salesnav` line
       is needed; that file belongs to another session.
   - **Needs a real login:** that LinkedIn pages carry the voyager "Me" bootstrap the reader reads (its `data-x--`
     fixtures are synthetic and unverified), and that a page Content-Security-Policy does not block the evaluated
     reader.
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
   - **Done in code (Workstream B):** `executeRpaTask` replaces any caller-supplied account with the server
     resolution (`rpaWorker/rpaProviderAccountResolver.ts`).
     - The acting user comes from the action of record (`community_ai_actions.acting_user_id`, read by id and
       organization).
     - For LinkedIn the account is that user's bound member. For other platforms it is the user's own non-revoked
       `rpa_sessions` binding. Several bindings count as ambiguous and stay unbound; none is guessed.
     - An unreadable binding is refused before a queue row exists.
     - The account is carried on the durable row (`rpa_retry_queue.provider_account_id`, added in place to the
       NOT-applied 20270314000001, with a shape CHECK and postconditions; `rpa_retry_queue_accept` gained an
       optional 9th argument).
     - The retry flush re-resolves the account and refuses a changed binding as terminal
       `RPA_SESSION_ACCOUNT_CHANGED`.
   - **Still open:**
     - Any manual RPA path that builds an `RpaTask` outside `executeRpaTask`. None is known today; check before
       activation.
     - Applying 20270314000001 is its own owner ask, together with its release (see its header).
3. **Apply migration 20270315000010.** This is its own owner ask. It is not applied anywhere and
   is edited in place until it is.
   - Before applying, replay it on a throwaway database and run
     `backend/tests/realschema/rpa_session_store_s3_2.test.ts`.
   - After applying, run `VACUUM (VERBOSE OFF) public.rpa_sessions;`. The superseded plaintext
     tuples stay in the heap until a vacuum, and a vacuum can't run inside the migration's
     transaction.
   - Plaintext in backups, PITR and WAL only goes away when their retention runs out. Record that
     date.
   - Agent F, 2026-11-29 (`RELEASE-READINESS-PLAN.md` section 3; owner decision D6):
     - **Expected effect in Production.** The 4 Production rows (internal Omnivyra company) were already
       overwritten by the 2026-11-10 containment, with marker reason `containment_17a`. 010 skips them
       byte-for-byte, keeps `reauth_reason = 'containment_17a'` (F-R5: digits are now allowed), scrubs
       **0** rows and writes **0** audit rows. This was proven locally on rows shaped like Production's
       (`C:/omnivyra-archive/tools/agentF/f-migration-data-proof.sql`). D4 **Q7** proves it on Production:
       count-only, needs owner approval. Any other Q7 result means the login block leaked: stop.
     - The file now sets `lock_timeout 5s` and `statement_timeout 120s` (K3).
     - **Secure deletion.** Run D4 **Q8** before and after. VACUUM reclaims space but does not zero it. For a
       4-row table the owner may approve `VACUUM FULL public.rpa_sessions;` (milliseconds; nothing reads the
       table while login is blocked).
     - **Backups.** Production has PITR OFF and 7-day daily backups (read 2026-11-23), so every backup holding
       the plaintext should have expired around 2026-11-17. The owner confirms this on the dashboard, and
       confirms that no pre-2026-11-10 dump or offsite copy exists.
     - **The real remedy is revocation at the provider** (sign out the sessions behind the 4 rows). Whether
       that was done on 2026-11-10 is an open owner question.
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
   - **F-R1 (Agent F, 2026-11-29): it never re-enables plaintext storage.** In the same transaction it
     replaces the at-rest CHECK with `rpa_sessions_no_plaintext_chk`. `storage_state` must be a v1 envelope
     or a content-free marker, and never carries `cookies` or `origins`. The CHECK is validated, and the
     postcondition checks it. So pre-branch code that writes plaintext is refused at the database (23514).
     A re-apply of 010 replaces the guard with the stronger at-rest CHECK. Proven locally: a plaintext insert
     after the rollback is 23514, and a marker is admitted (control).
9. **Live-provider checks are owner-run.** No test in this repository logs in to a real platform.
   The first real login and RPA task after activation are run by the owner and checked in
   Production.
10. **Put the reader in the worker image** (Workstream B). Add `COPY lib/salesnav ./lib/salesnav` to the
    production stage of `Dockerfile.worker`, which another session owns. Without it, both the identity check
    (item 1) and the Playwright Sales Navigator read (`rpaWorker/salesNavPlaywrightReader.ts`) refuse, failing
    closed.
11. **Wire the Playwright eligibility into the Control Plane** (Agent A). Pass
    `sessions: RPA_TENANT_SESSION_ELIGIBILITY` (from `rpaWorker/tenantSessionEligibility.ts`) in the
    `EngineSelectionDeps` that the submit route gives `submitSalesNavExtraction`. Until then the default
    `TENANT_SESSIONS_UNAVAILABLE` answers `unavailable`. Either way, while login is disabled the answer is
    ineligible.
12. **Linux browser soak.** Run `docs/automation-control-plane/PLAYWRIGHT-SOAK-PLAN.md`. That covers launch and
    close, the close latency against the 2 s shutdown grace, force-kill of a hung browser, tini, the hard-exit
    backstop and restart. Record the results "@ sha". It is prepared and has not been run.
13. **DONE (dee64661f, `salesNavDriverEngineStops.test.ts`; noted by C11).** **Driver parity for pause and close** (salesNav `loop.ts` owner). The in-process driver has no channel for the
    reader's `auth_expired`, `rate_limited` and `refused` outcomes; the extension sends these to `/pause` and
    `/close`. The Playwright reader submits them as unknown `page_unconfirmed` with no leads. Nothing is ingested,
    but the run ends `unknown` instead of pausing for re-authentication.

## Out of scope for activation

- The worker's login-wall wipe is fenced on the row version it restored (review2 S3-5).
- Store audits set `company_id` only for an organization that is a `companies` row (review2 S3-6).

Both are already in the tree and need no further action.
