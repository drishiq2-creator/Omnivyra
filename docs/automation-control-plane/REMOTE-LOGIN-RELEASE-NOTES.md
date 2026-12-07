# Sales Navigator server sign-in: release notes and owner steps

Branch `feat/salesnav-server-login-20261207`. Local only: nothing here has been pushed, applied or deployed. Read together with `REMOTE-LOGIN-THREAT-MODEL.md`.

## Behaviour changes to know before release

### 1. Member-wide cool-down also applies to existing extension users (G-FLOW N-2; the owner will be asked)
After LinkedIn shows a security checkpoint, or a rate-limit notice or HTTP 429, on a member's Sales Navigator reading, **no new reading starts for that LinkedIn member**:
- **What is blocked:** submit, resume and worker dispatch, on every transport, the extension included.
- **For how long:** a checkpoint blocks for 24 h. A rate limit blocks until the stated `Retry-After` (capped at 7 days), or 24 h when none was stated.
- **Where it shows:** the answer is 429 `MEMBER_COOLING_DOWN` with `until` and `retryable: false`.
- **Behaviour change:** before this branch, a DOM rate notice in the extension only ended that run. Now the member cannot start another run for 24 h.

The block holds through a resume and through a cancel (G-FLOW B-1). The stop is recorded durably as an `audit_events` row: action `salesnav_member.cooldown` (or `salesnav_member.cooldown_long` when a stated `Retry-After` ends more than 24 h later), resource `salesnav_member/<member id>`, company the run's company. No new table or column was added.
- It is also recorded when the engine pauses or closes with the page **not attempted** (the SQL stop path; G-FLOW D1).
- A user's **cancel** of a run still carrying a checkpoint or rate-limit stop inside its cool-down first makes sure that signal exists. If it cannot be written, the cancel is refused with 503 `COOLDOWN_SIGNAL_UNRECORDED` and the run keeps its stop (G-FLOW D2). A pause or close is never refused for this.
- **Availability bound (G-FLOW E2):** this read runs on every submit, resume and dispatch claim, for extension users too. It selects only the needed column; filters company, action and member in SQL; reads ordinary signals over 24 h and long stated ones over 7 days; and fails closed (`store_unreadable`, 503) after 3 s.
- **Workflow cancel (not reordered):** `cancelBrowserExtractionWorkflow` (`browserExtractionResumeService.ts`) closes the suspended workflow execution FIRST, by design, so no wake-up can resume it, and then cancels the run. If that run cancel is refused (503, e.g. `COOLDOWN_SIGNAL_UNRECORDED` or a store read error), the workflow is already failed but **the run can stay paused**. It remains cancellable from the Sales Navigator page (Cancel).
- **Monitor after release:** the rate of 503 `STORE_UNREADABLE` answers on `POST /api/salesnav/extractions` (and resume / cancel). The cool-down read now runs on every submit for every transport and fails closed, so a rise there means existing users are being refused.
- **Fail-closed company key (G-SEC S2):** the `company_id` of a cool-down or revoke signal is null only when the companies read **succeeded** and found no row (an organisation that is not a companies row). A failed read refuses: the signal is not written, a reader answers unreadable, `/disconnect` answers 503 with `live_revoke_requested: false`, and the worker closes the sign-in.
- **Follow-up at the next migration (not written now):** a partial index on `audit_events (resource_id, created_at DESC) WHERE action IN ('salesnav_member.cooldown', 'salesnav_member.cooldown_long', 'salesnav_login.revoke_requested')`.

The owner may later allow a resume once the user has cleared the checkpoint. Today's version is the safe one.

### 2. Extension bind fails closed when the server-login binding cannot be read (pinned)
The binding port now also checks the user's server-login binding, the one with transport `rpa`. If that read fails, `/api/salesnav/bind` answers `store_unreadable` (503) instead of continuing. Continuing could otherwise reach a 409 or a bind.

This is intended: no bind is recorded without both bindings agreeing. It is pinned in `salesNavServerLoginBindingC7.test.ts`.

### 3. Sign-in is for Company Admins only (owner 2026-12-07)
- `REMOTE_LOGIN_ROLES` is `[COMPANY_ADMIN]`.
- The membership and role are re-read at every 15 s re-check and before the save (G-SEC F3). A demoted or removed admin's live sign-in is closed; a demoted admin's save never happens.
- Disconnect stays open to the session's owner and to any Company Admin.

### 4. Disconnect ("You can disconnect it at any time, and it is then deleted")
Route: `POST /api/salesnav/remote-login/disconnect`. It is always mounted, whatever the sign-in switches say.
- **Revoke signal:** writes the live-revoke signal `salesnav_login.revoke_requested` as a checked insert. If that write fails, the route answers 503 with `live_revoke_requested: false`.
- **Stored sessions:** revokes and deletes every `salesnav_read` session the user holds in the company, including one saved but not yet bound.
- **Live sign-in:** closed at the worker's next 15 s re-check.
- **Save window:** a revoke that lands while a sign-in is saving still wins. The sealed row is revoked at once, and the session finishes `revoked`. If that wipe cannot be **proven** (read back as a content-free marker), the session finishes `revoke_not_proven`, and the panel and the audit say the stored session may still exist and the user should disconnect again (G-SEC N2).
- **Ordering (G-SEC B1):** the route inserts the live-revoke signal **before** it reads any stored session. A sign-in saving in between is either found by that read or sees the signal in its own after-save check.
- **Limits:** rate-limited to 10 calls per minute per (company, caller), using the shared rate limiter in strict mode. An admin's target must be a UUID and must belong to the company.

### 5. Disconnect during a drive: one page of slack, and a re-sign-in pauses the run (G-FLOW N-5)
- **One page of slack.** `salesNavReaderSessionPort` checks that the stored session is still the same active version inside `readPage`, before each page. A page that has already passed that check when the disconnect lands completes: its leads are submitted and counted. That is **at most one page (25 leads or fewer)**. The next page pauses the run `auth_expired` / `logged_out` as `not_attempted`. Its allowance reservation is released, never refunded. A retry with the same (run, page) key replays, so nothing is counted twice.
- **A legitimate re-sign-in mid-drive also pauses the run.** Signing in again changes the stored session's version (`updated_at`), so the same per-page check pauses a running drive even though nothing was revoked. The run then needs a **manual resume**.

## Owner and operator steps (none done)

1. **Daily contact limit, owner decision: 150 default, 200 max.** No code or migration change; the database default with no policy row stays 200. A Super Admin records one policy row:
   - **Route:** `POST /api/super-admin/salesnav-seat-evidence`.
   - **Body:** `{ "companyId": "<any company the Super Admin can open>", "action": "set_policy", "defaultDaily": 150, "maxDaily": 200 }`. `companyId` only resolves the Super Admin actor; the policy is global.
   - **Effect:** it inserts a new effective-dated row into `salesnav_allowance_policy` (category `sales_navigator`) through `setCentralPolicy` (`backend/services/salesNav/allowancePolicy.ts`). The database audits it.
   - **UI:** the existing page `/super-admin/salesnav-seat-evidence`. Its policy form defaults to 150 and 200.
   - **Check:** `GET` on the same route returns `policy: { state: 'set', defaultDaily: 150, maxDaily: 200, effectiveFrom }`.
2. **Migration `20270315000010` (`rpa_sessions`)** must be applied before any sign-in. The token route now refuses with 503 `STORE_NOT_READY` until it is (G-FLOW N-7).
3. **`ws` package:** a transitive dependency (lockfile `ws@8.22.0`), not declared in `package.json`. Declaring it needs an owner-approved `npm install`.
4. **Production configuration:** the environment variables and the Railway public domain are listed in `REMOTE-LOGIN-THREAT-MODEL.md`. The worker refuses to mount the sign-in endpoint if `DEBUG` enables Playwright protocol logging (`pw:protocol`, `pw:*` or `*`), because that would log typed text and cookies.

## Token-key rotation plan (G-SEC F9)
- **Key:** sign-in tokens are signed with `RPA_AUTH_SECRET`, falling back to `AUTH_SECRET`. The HMAC is domain-separated from the 410 hand-over tokens.
- **Lifetime:** a token lives 60 s, is single-use, and is checked against the worker clock with 5 s of skew.
- **To rotate:** set the new value on both Vercel and the Railway worker, then redeploy both.
- **Effect:** only sign-ins started in that minute fail, and the user simply starts again. No dual-key window is needed.

## Unbinding a member (G-FLOW N-4: no UI, the owner will decide)
A disconnect keeps the binding (which LinkedIn member the user signs in as), because it holds no secret. To let a user sign in as a **different** member, an operator removes the server-login binding. Do this only after the stored session is revoked, and check the session row first. **Wait out any open cool-down before releasing ownership (step 3):** the cool-down signal is read by the owning company, so releasing ownership during a cool-down would let another company start reading that member at once.

```sql
-- 1) the stored session must already be revoked (session_state 'revoked', no ciphertext)
select session_state, revoked_at from public.rpa_sessions
 where organization_id = '<company uuid>' and platform = 'linkedin' and provider_account_id = '<member id>';
-- 2) remove ONLY that user's server-login binding (transport 'rpa'); the extension binding is untouched
delete from public.salesnav_member_bindings
 where organization_id = '<company uuid>' and user_id = '<user uuid>' and transport = 'rpa' and member_id = '<member id>';
-- 3) optional: release the member's company ownership ONLY if no binding of any transport remains for it
delete from public.salesnav_member_owner o
 where o.member_id = '<member id>' and o.organization_id = '<company uuid>'
   and not exists (select 1 from public.salesnav_member_bindings b where b.member_id = o.member_id);
```

## Still UNVERIFIED (owner-run first sign-in)
- The Arkose challenge hosts (`LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED`) and their frame paths (`/fc/`, `/v2/`, in `LINKEDIN_LOGIN_CHALLENGE_FRAME_PATHS_UNVERIFIED`). Sub-resources on those hosts are allowed by host only: the egress proxy sees only the CONNECT host, so it cannot judge paths.
- Whether the installed headless shell supports `Page.startScreencast`.
- Railway's `X-Forwarded-For` behaviour (`SALESNAV_REMOTE_LOGIN_TRUST_PROXY`).
- Whether the `audit_events` reads behind the cool-down and revoke signals use the `(company_id, created_at)` index in production.
