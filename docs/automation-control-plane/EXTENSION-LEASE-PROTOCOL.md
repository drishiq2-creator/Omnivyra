# Extension lease protocol — Sales Navigator run lease (client contract)

Status: **server side built and tested locally only** (branch `fix/round2-salesnav-20261128`, migration
`20270315000020`, not applied anywhere). Nothing here is deployed or enabled. `SALESNAV_EXTENSION_LEGAL_CLEARED`
stays unset, so every call below that continues work ends at the legal stop (§8) until the owner clears it.

This is the contract the Chrome extension (`C:/omnivyra-extension`, `background/li15Worker.js`, Sales Navigator
loop `snTick`) has to implement to drive a **lease-managed** run. The server is `backend/apiHandlers/salesNav/
extensionRoutes.ts` over `backend/services/salesNav/loop.ts` / `runLease.ts`. The background is in
`CONTROL-PLANE-CONTRACT.md` (§3 lease and fencing, §7a legacy vs lease-managed).

Every request below is the existing **v15 HMAC-signed POST** (`signedPost`), same headers, same session. Bodies are
JSON objects. Field names are exact and case-sensitive.

## 1. Concepts

| Term | Meaning |
|---|---|
| run | one `salesnav_extraction_runs` row, the id from `POST /api/salesnav/runs/open` |
| **legacy run** | a run no lease was ever taken on (server: `lease_generation = 0`). Today's builds drive these without any lease field, unchanged. |
| **lease-managed run** | a run whose lease was ever claimed, or whose engine the Control Plane selected (`lease_generation ≥ 1`). It **never** becomes legacy again. |
| `leaseInstance` | **the client's claimant id**, chosen by the client: 8–64 characters of `[A-Za-z0-9_-]`. |
| lease owner | derived **by the server** from the verified session **plus** `leaseInstance` (one-way hash). The client never sends or sees an owner. |
| `leaseGeneration` | the fencing token, an integer ≥ 1 returned by a successful claim. It is presented on every run call. |
| `leaseExpiresAt` | ISO time at which the lease lapses unless renewed. TTL is **110 s** today (server constant). Do not hard-code it: use the returned `leaseExpiresAt`. |

### 1.1 Choosing `leaseInstance`

- Generate it **once per extraction loop instance**, with `crypto.getRandomValues` (for example 16 random bytes as
  hex, which is 32 characters).
- **Decided (Control Tower, 2026-11-28): the instance lives in worker memory only and is NEVER reused after a
  service-worker restart.** A restarted worker claims with a fresh instance. Reusing it (the earlier draft of this
  section suggested `chrome.storage.session`) would let a restarted worker re-claim as the same claimant
  (`already_held`) while a page the dead worker reserved, and may have read, is still outstanding, and read that
  page again. With a fresh instance the server refuses (`held_by_other`) until the old lease lapses, and a lapse with
  a page reserved closes the run `unknown/response_lost` for reconciliation: a page is never read twice.
- Consequence for MV3 (the worker is usually stopped between one-minute ticks): the client **releases the lease
  after every recorded page** and claims again on the next tick with a new instance, so a lease is never held
  across ticks (the generation advances by 2 per page; that is expected). Implemented in the extension at
  `ext/ws3-run-lease-20261128` (1438369).
- Never share one instance between two loops. Two loops with the same session and **different** instances are two
  holders: the second is refused (`held_by_other`) while the first one's lease is live. That is the protection.
  Reusing one instance in two loops defeats it.
- Never log it, and never send it anywhere but these routes.

## 2. Calls

### 2.1 `POST /api/salesnav/runs/:id/lease`

| `action` | Body | Success (200) |
|---|---|---|
| `claim` | `{ action: 'claim', leaseInstance }` | `{ outcome: 'claimed' \| 'already_held', leaseGeneration, leaseExpiresAt }` |
| `renew` | `{ action: 'renew', leaseInstance, leaseGeneration }` | `{ outcome: 'renewed', leaseGeneration, leaseExpiresAt }` |
| `release` | `{ action: 'release', leaseInstance, leaseGeneration }` | `{ outcome: 'released' }` (no generation) |

- `claimed`: a new generation was issued. Store it and replace any generation stored for this run.
- `already_held`: the same claimant (session + instance) still holds a live lease. It is a renew in place: same
  generation, new expiry. This also holds when this claimant has a page reserved. A re-claim by the holder is never
  treated as a lapse.
- Membership: `claim` and `renew` need an **active** membership. `release` is an outcome report and is accepted
  for the session's own run without one, like `/pause` and `/close`.
- Member: all three need the session's user to have bound **the run's own LinkedIn member** (via `/api/salesnav/bind`).
  Otherwise the answer is `403 { error: 'LEASE_REFUSED', outcome: 'run_not_owned_by_session_member' }`.

Refusals:

| HTTP | Body | Meaning | Client action |
|---|---|---|---|
| 400 | `{ error: 'LEASE_INSTANCE_REQUIRED' }` | missing or malformed `leaseInstance` | bug: fix the client |
| 400 | `{ error: 'LEASE_ACTION_INVALID' }` / `'LEASE_GENERATION_REQUIRED'` / `'RUN_ID_REQUIRED'` | malformed call | bug |
| 403 | `{ error: 'GATE_CLOSED', reason: 'legal_not_cleared' }` | legal stop (claim and renew only) | stop. Show nothing new. |
| 403 | `{ … code: 'EXTENSION_MEMBERSHIP_INACTIVE' }` | membership not active | stop (the existing auth handling) |
| 403 | `{ error: 'LEASE_REFUSED', outcome: 'run_not_owned_by_session_member' }` | not this user's member's run | stop for this run |
| 404 | `{ error: 'RUN_NOT_FOUND' }` | no such run for this company | drop the run |
| 409 | `{ error: 'LEASE_REFUSED', outcome }` | see below. **No generation is ever returned on a refusal.** | see below |
| 503 | `{ error: 'LEASE_UNREADABLE' }` / `{ error: 'STORE_UNREADABLE' }` | the server could not get an answer | do not proceed. Retry on a later tick. |

`outcome` values on `409`:

| `outcome` | From | Meaning | Client action |
|---|---|---|---|
| `held_by_other` | claim | another claimant (another instance, session or worker) holds a live lease | do nothing for this run on this tick |
| `reconciliation_required` | claim | the previous holder's lease lapsed **with a page reserved**. The page may have been read, so the server closed the run `unknown/response_lost`. | stop. The run is closed. Show its status from `/status`. |
| `engine_not_selected` | claim | the run is held by the other engine (Playwright) | stop for this run |
| `run_not_running` | claim / renew | the run is not `running` (paused, closed, queued) | stop. Read `/status` for the reason. |
| `not_browser_run` | claim | an API-transport run | drop |
| `lease_lost` | renew | you no longer hold the lease: another claimant, a release, a handoff, an uncertain close or a reconciliation took it | **stop at once** (§5) |
| `lease_expired` | renew | your lease lapsed before this renew; a lapsed lease is never renewed | **stop at once** (§5) |
| `not_holder` | release | nothing to release (not yours, or a stale generation) | forget the stored lease |
| `reservation_outstanding` | release | you have a page reserved. Releasing would hide a page that may be in flight. | submit that page's outcome to `/pages` first (§4), then release |
| `owner_invalid` / `ttl_invalid` | claim / renew | server-side bug | report it. Do not proceed. |

### 2.2 Run calls carry the lease

On a lease-managed run, add both fields to every one of these bodies, in addition to the existing fields:

```json
{ "leaseGeneration": 3, "leaseInstance": "9f2c…" }
```

| Route | Existing body | Lease check |
|---|---|---|
| `POST /api/salesnav/runs/:id/next` | `{ attestedMemberId }` | the server **renews** the lease as its first step |
| `POST /api/salesnav/runs/:id/pages` | `{ pageIndex, finalUrl, outcome, unknownCode?, hasNextPage, listTotal, leads, reader_version, attestedMemberId }` | the server **renews** the lease as its first step |
| `POST /api/salesnav/runs/:id/pause` | `{ status: 'auth_expired' \| 'paused_engine_unavailable', code }` (§2.5) | must be the live holder (no renew) |
| `POST /api/salesnav/runs/:id/close` | `{ status, code, retryAfterAt? }` | must be the live holder (no renew) |
| `POST /api/salesnav/runs/:id/cancel` | `{}` | **none**. A user's cancel is always accepted. |

Refusals added on these routes, for lease-managed runs only:

| HTTP | Body | Meaning |
|---|---|---|
| 409 | `{ error: 'LEASE_REQUIRED' }` | no valid lease presented: `leaseGeneration` missing or not an integer ≥ 1, or `leaseInstance` missing or malformed |
| 409 | `{ error: 'LEASE_FENCED', reason }` | the presented lease is not the live one. `reason` is the renew outcome (`lease_lost`, `lease_expired`, `run_not_running`). |
| 503 | `{ error: 'LEASE_UNREADABLE' }` | the server could not check the lease |

A fenced call changes nothing. No cap is consumed, nothing is screened or ingested, and the run is not closed or
paused. That includes a `/next` with a wrong `attestedMemberId`, which closes the run `refused/member_mismatch`
only when it comes from the live holder.

The `/next` and `/pages` success answers are unchanged: a signed `read` command (verify it exactly as today),
`paused`, `stop`, and the page counts — plus the two answers of wire contract W2 below.

### 2.3 Resubmit, never re-read (wire contract W2, review 3 R3-2)

- On a lease-managed run, a `/next` from the live holder whose page is **already reserved** (it asked before and has
  not recorded that page yet) answers `200 { command: 'resubmit', pageIndex }`. No cap is consumed and no read
  command is issued. Only the reserving holder can get this answer (anyone else is fenced or closes the run
  `unknown/response_lost`).
- On `resubmit` the client **re-POSTs the outcome it already holds** for that `pageIndex` to `/pages` (the same leads,
  `hasNextPage`, `listTotal`, …). It must **not** navigate to or read the page again.
- A client that no longer holds that outcome (worker restarted, storage lost) must not re-read either: it pauses or
  closes with `pageDisposition: 'attempted'` (§2.4, the default), which records the page as uncertain for an operator.
- `/pages` for a page that is already recorded (its index is behind the run's position) answers
  `200 { recorded: false, reason: 'page_already_recorded', pageIndex, run }` and ingests nothing. Treat it as success.
- The server ingests a page BEFORE it records it, so a resubmission after an ingest-then-record failure ingests the
  same leads again; identical records resolve to the existing person and evidence (no new person, no new evidence
  row — realschema `salesnav_page_end_to_end`).
- A legacy run (no lease ever taken) keeps the old behaviour: a repeated `/next` re-issues the same `read` without
  consuming again.

### 2.4 `pageDisposition` on `/pause` and `/close` (wire contract W3, review 3 R3-3)

An engine-reported `/pause` or `/close` sent while a page is reserved may say what happened to that page:

```json
{ "status": "auth_expired", "code": "checkpoint", "leaseGeneration": 3, "leaseInstance": "9f2c…",
  "pageDisposition": "not_attempted" }
```

| `pageDisposition` | Send it when | Server |
|---|---|---|
| `not_attempted` | you **never navigated** to the reserved page: e.g. the `auth_expired` login wall / checkpoint was detected before navigating, or a renew failed before navigating | releases the reservation **without** recording it as uncertain; the lease is released too (generation + 1). A paused run stays resumable by the user. The answer adds `pageDisposition: 'not_attempted'`. |
| `attempted` or absent | anything else (you navigated, you are not sure, you lost the outcome) | today's behaviour: the page is recorded as uncertain and the run waits for an operator reconcile |

- Honoured only from the **live fenced holder** (the exact instance and generation, lease not lapsed, for the page
  it reserved). Any other caller is refused `LEASE_FENCED` as before; if the server cannot apply it (the run changed
  under it), it falls back to the `attempted` behaviour. The answer says which disposition was applied: only an
  answer carrying `pageDisposition: 'not_attempted'` means the page was released as not attempted.
- Never send `not_attempted` after the tab started loading the page URL. When in doubt, omit it.
- The cap consumed for that page stays spent.
- After a `not_attempted` stop you hold no lease: claim again on the next tick if the run is running again.

### 2.5 The engine stops before opening the page: `paused_engine_unavailable` (Workstream D, 2026-11-28)

Server support: `20270315000020` (section 2b + `salesnav_run_lease_stop_not_attempted`), `contract.ts`
(`SALESNAV_PAUSE_CODES.paused_engine_unavailable`), `loop.ts reportPause`. Local only until that migration is applied.

**The case.** The client's renewal deadline (§5: no `200` renew before `leaseExpiresAt` minus 15 s) passes **before**
the tab started loading the reserved page, or the extension is shutting down / going offline with a page reserved
that it has not navigated to. The engine is unavailable, not LinkedIn, and nothing was read.

**Today (replace this).** The client closes the run:

```json
POST /api/salesnav/runs/:id/close
{ "status": "failed", "code": "transport_error", "leaseGeneration": 3, "leaseInstance": "9f2c…",
  "pageDisposition": "not_attempted" }
```

That ENDS the run (`failed/transport_error`, `closed_at` set): the user must start the list again.

**Change to.** Pause it instead, with the same lease fields and disposition:

```json
POST /api/salesnav/runs/:id/pause
{ "status": "paused_engine_unavailable", "code": "lease_unconfirmed", "leaseGeneration": 3, "leaseInstance": "9f2c…",
  "pageDisposition": "not_attempted" }
```

| `code` | Send it when |
|---|---|
| `lease_unconfirmed` | the renewal deadline passed (no confirmed renew) before you navigated to the reserved page |
| `engine_offline` | the extension / browser is shutting down or going offline before it navigated to the reserved page |

Answer `200 { paused: true, pageDisposition: 'not_attempted' }`: the reservation and the lease are released
(generation + 1), no page is uncertain, the run is `paused_engine_unavailable` and the user can **Resume** it in the
web app (it then continues at the same page). Answer `200 { paused: true }` (no `pageDisposition`): the server could
not apply the release; the page is recorded uncertain and resume waits for an operator reconcile.

Rules:
- Only while you are still the **live holder**. If the lease already lapsed server-side the call is refused
  `409 LEASE_FENCED`; then follow §5 (stop, do not retry) - there is nothing more to send.
- Send `pageDisposition: 'not_attempted'` only if the tab never started loading the page URL (§2.4). If you had
  started, send the pause **without** it (the page becomes uncertain; an operator reconciles).
- With no page reserved, the same `/pause` (without `pageDisposition`) pauses the run; prefer it over `release`
  when the run should continue later rather than be picked up by another engine.
- Keep `/close {failed, transport_error}` only for a transport failure that is not an engine stop (a failed
  request the engine cannot classify). Never send `/close` for a lapsed renewal any more.
- On `/next` such a run answers `{ command: 'paused', status: 'paused_engine_unavailable', code }`: stop this tick,
  as for any pause (§3); do not resume it yourself.
- `422 CODE_NOT_ALLOWED`: any other code with `paused_engine_unavailable` (and `paused_daily_cap` from a route).

## 3. One tick (the order matters)

```
1  POST /runs/open                                   -> run (or none). status 'queued' -> nothing to do this tick
2  have a stored { instance, generation } for run?   -> renew  (on 409: §5; on 200: keep going)
   else                                              -> claim  (on 409/403/404/503: per the tables; on 200: store)
3  read the signed-in member from an open LinkedIn tab NOW (section 12.2); none -> send no attestedMemberId
   POST /runs/:id/next  {attestedMemberId, attestation, leaseGeneration, leaseInstance}
     read   -> verify the envelope exactly as today (snVerifyNext)
     resubmit -> re-POST the held outcome of `pageIndex` to /pages (§2.3); never re-read
     paused -> stop this tick (do NOT release: the run continues later; let the lease lapse or renew next tick).
               status auth_expired: nothing was reserved - show "Sign in to LinkedIn, then press Resume" (section 12)
     stop   -> the run ended: release (§4), clear the stored lease
     409 LEASE_* -> §5
4  pacing floor (EXTRACT.paceMs). If >= 30 s since the last successful lease call: renew
5  navigate, probeExtract. If >= 30 s since the last successful lease call: renew
6  POST /runs/:id/pages {…, leaseGeneration, leaseInstance}
     200 -> if run.status != 'running' (completed / unknown / …): release (§4), clear the stored lease
     409 LEASE_* -> §5 (do NOT resubmit the page)
```

## 4. Renewal cadence and release

- The server renews at every `/next` and every `/pages`. The client additionally calls `renew` **whenever 30 s
  have passed since its last successful lease call while it is working on a page**: during the pacing wait, during
  rendering, and before `/pages`. With TTL 110 s this keeps more than 70 s of headroom. The longest unrenewed
  window in today's reader is 81 s, which fits the TTL even without extra renews.
- Renew only while you are actually working on the run. A loop that has stopped must not keep a lease alive.
- **Release** when the run ends by the extension's own observation (`/next` answered `stop`, or `/pages` answered a
  closed run), or when the user signs out or the loop shuts down **with no page reserved**. If release answers
  `reservation_outstanding`, first submit the outstanding page: its real outcome, or
  `{ outcome: 'unknown', unknownCode: 'page_unconfirmed', … }` if it was not read to the end. Then release.
- If release is not possible (offline, browser closing), let the lease lapse: after 110 s anyone may claim. If you
  had a page reserved, the next claim by another claimant closes the run `unknown/response_lost`, because the page
  may have been read. That is intended.

## 5. Losing the lease (`LEASE_FENCED`, renew `lease_lost` / `lease_expired`)

The lease is gone, and the server will not accept anything from this claimant for this run.

1. **Stop at once.** Do not navigate, do not extract, and do not send `/pages`, `/pause` or `/close` for this run.
   A fenced `/pages` is refused anyway, and its leads are never ingested.
2. **Do not resubmit a page** that was refused with `LEASE_FENCED`. That page's outcome now belongs to the server.
3. **Do not release.** The lease is not yours to give back.
4. Clear the stored `{ instance, generation }` for the run and close its tab.
5. Never adopt a generation from anywhere else. Never "retry" with `generation + 1`.
6. A later tick starts again from step 1. A fresh `claim` decides:
   - `held_by_other` or `engine_not_selected`: someone else has the run;
   - `reconciliation_required`: the run is now closed;
   - `claimed`: a new generation, and the run continues from the **server's** position via `/next`.

If a lease call **times out** or fails on the network, you do not know whether it applied. Do not start a new page
on the strength of an unconfirmed lease. Continue only after a later renew returns `200`, and stop if none
succeeds before `leaseExpiresAt` minus 15 s.

## 6. `LEASE_REQUIRED` on a run you thought was legacy

The run is lease-managed: someone claimed it, or the Control Plane selected its engine. Claim it (§2.1). A
protocol-speaking build should **always claim before its first `/next`**. Claiming a legacy run makes it
lease-managed from then on. After that, an older build on the same account gets `LEASE_REQUIRED` for that run.

Claiming a legacy run while an older build has a page reserved returns `reconciliation_required`. The run is then
closed `unknown/response_lost`, because the page may have been read.

## 7. Legacy runs (unchanged)

A run no lease was ever taken on accepts today's bodies without `leaseGeneration` / `leaseInstance`, and behaves
exactly as before. The lease fields are ignored on such a run. Legacy mode will be **removed** in a later server
release, once a build that implements this document is the minimum supported extension version. From then on
every run is lease-managed, and a call without a lease is refused `LEASE_REQUIRED`.

## 8. Legal stop and other stops

- While `SALESNAV_EXTENSION_LEGAL_CLEARED` is not exactly `true`, the following answer
  `403 { error: 'GATE_CLOSED', reason: 'legal_not_cleared' }`: `claim`, `renew`, `/bind` and `/pages`.
  `/next` answers `stop` with `refused/gate_closed`. Stop, and do not retry until the server's status says the
  route is open.
- `release`, `/pause`, `/close` and `/cancel` stay available (they only stop work).
- A paused run (`auth_expired`, `paused_daily_cap`, `paused_engine_unavailable`) is resumed by the **user** in the web app, never by the
  extension. If it was paused with a page reserved, it cannot be resumed until an operator reconciles that page.
  The extension sees `run_not_running` on claim until then.

## 9. Checklist for the extension change

- [ ] Generate `leaseInstance` per loop in worker memory only (§1.1); never persist or reuse it after a restart.
- [ ] `claim` before `/next` on every tick; release after every recorded page (§1.1).
- [ ] Send `leaseGeneration` + `leaseInstance` on `/next`, `/pages`, `/pause` and `/close` (not `/cancel`).
- [ ] Renew every 30 s while working on a page (§4).
- [ ] Handle every outcome in §2.1 and §2.2. On `LEASE_FENCED`, `lease_lost` or `lease_expired`, follow §5 exactly.
- [ ] Release at the end of a run, only with no page reserved (§4).
- [ ] A renewal deadline that passes before the page was opened -> `/pause {paused_engine_unavailable,
      lease_unconfirmed, pageDisposition: not_attempted}`, NOT `/close {failed, transport_error}` (§2.5).
- [ ] Never log `leaseInstance` or the generation together with the session. Never send them to any other host.
- [ ] Tests: a second loop with another instance is refused; a lost lease stops the loop with no `/pages` sent;
      a restarted worker (fresh instance) is refused `held_by_other` and the page is never re-issued; release
      refused while a page is reserved.

## 10. Notes from the first client implementation (2026-11-28)

- The run status view (`/status`, `/runs/open`, and the web page) now carries `reconciliationRequired: true` when a
  page may have been read and is waiting for an operator reconcile (it does not expose the page index). Resume is
  refused (`reconciliation_required`) until then; show a stopped state with no Resume.
- Review 3 R3-9: the view also carries `neverStarted: true` when the run provably never started (still `queued`, or
  closed after waiting for customer intervention, with nothing read and no page ever reserved). A queued run that the
  stale window closed keeps the existing `unknown/run_stale` status/code; show it as "not started", not "stalled".
- 400 order: the route checks `LEASE_INSTANCE_REQUIRED` before `LEASE_ACTION_INVALID`.
- On a run that is not `running`, `/next` answers `paused` / `stop` before any lease check (no fence needed to learn
  that a run has stopped).
- The extension's own `/pause` (for example `auth_expired`) sent while a page is reserved records that page as
  uncertain (§S4-2): that run cannot be resumed until an operator reconciles it - unless the pause carries
  `pageDisposition: 'not_attempted'` from the live holder (§2.4, review 3). Operators reconcile through
  `POST /api/super-admin/salesnav/reconcile-page`.

## 11. Minimum extension version (server half, Agent E 2026-11-28) - OFF by default

Server: `backend/services/extensionVersionPolicy.ts` (one parser, one comparison). Client contract: the extension's
`docs/EXTENSION-ROLLOUT-PLAN.md` section 4 - every request carries `X-Omnivyra-Extension-Version: <manifest version>`
(the Sales Navigator bodies may also carry `extension_version`; the header wins). **A missing or malformed version is a
released (old) build.**

| Surface | Switch (enabled ONLY by the exact string `true`) | Threshold (default) | When enforced |
|---|---|---|---|
| Sales Navigator lease-managed operations | `SALESNAV_EXTENSION_MIN_VERSION_ENFORCED` | `SALESNAV_EXTENSION_MIN_VERSION` (`1.0.1`) | `lease` claim / renew, and `/next` / `/pages` of a **lease-managed** run, answer `409 { error: 'EXTENSION_UPGRADE_REQUIRED', reason: 'version_missing' \| 'version_below_minimum', minimumVersion }` before anything is reserved, read or ingested. A **legacy** run (generation 0) and the stop calls (`/pause`, `/close`, `/cancel`, lease `release`) are never refused by version. |
| `/api/extension/commands` write commands | `ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED` | `ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION` (`1.5.3`) | a build below the minimum is handed no WRITE command; the row stays unclaimed (provably unsent). Read-only inbox syncs are unchanged. |

Why off: enforcing at deploy would refuse every released build at once (they send no version on these calls).
Switch each on only after the new builds are distributed and telemetry shows the released ones are gone (rollout plan
section 4, step 5). An unparseable threshold falls back to the default, never to "no minimum". The client shows the
server error and does not act.

## 12. Provider authentication before the first page (Round 4, Agent A, 2026-11-29)

Owner rule: a run may exist while it waits for LinkedIn sign-in, and the extension may be assigned and may **claim**
the lease. It may not start a provider operation - the extension's first one is navigating to a page, which it only
ever does for a page `/next` reserved - unless the server has positive evidence of LinkedIn authentication AND of the
run's bound member **for this request**. A heartbeat is never that evidence; neither is `/bind`, the stored binding,
an earlier `/next`, nor the Control Tower's availability read.

### 12.1 What the server requires (`loop.ts` `decideNextPage` `providerEvidence` hook = `extensionRoutes.ts` `providerEvidenceHook`, `providerAuthEvidence.ts`; review R-7: evaluated on the SAME read that decides "new reservation", so a page recorded concurrently can never yield a reservation without evidence)

Applies only where `/next` would reserve a NEW page of a **lease-managed** run (running, held by the extension, no
reservation outstanding for its next page). A `resubmit` (section 2.3) needs no `attestation` - nothing is navigated (the loop still checks `attestedMemberId` on every `/next`, as before).

| `/next` body | Result |
|---|---|
| `attestedMemberId` = the run's member AND a valid `attestation` | reservation as before (`read`) |
| `attestedMemberId` = the run's member, NO `attestation` | **default:** same pause, `reason: 'provider_attestation_absent'`; only with the rollback `SALESNAV_EXTENSION_ATTESTATION_REQUIRED=false` (exactly) is it accepted |
| `attestedMemberId` absent / unparseable | `200 { command: 'paused', status: 'auth_expired', code: 'logged_out', reason: 'provider_identity_absent' }` - the run PAUSES (resumable), nothing reserved, no cap spent |
| `attestation` sent and malformed (not exactly `{ source: 'linkedin_tab', observedAgeMs: <integer 0..60000> }`) | same pause, `reason: 'provider_attestation_malformed'` |
| `attestation.observedAgeMs` > 60000 | same pause, `reason: 'provider_attestation_stale'` |
| `attestedMemberId` = ANOTHER member | unchanged: `{ command: 'stop', status: 'refused', code: 'member_mismatch' }` (the loop's close), nothing reserved |

The pause is the shared `reportPause` under the presented lease (`pageDisposition: 'not_attempted'`), so a caller
that does not hold the lease gets `409 LEASE_REQUIRED / LEASE_FENCED` and changes nothing. A closed / unreadable
governance read is left to the loop (`gate_closed` close / 503), never turned into an auth pause. The customer sees
`needs_action` with `sign_in_linkedin` ("Sign in to LinkedIn in Chrome, then press Resume"); Resume re-checks
governance + entitlement, and the next `/next` must carry the evidence again.

### 12.2 Client contract (the extension change - NOT made here; this agent does not edit the extension repo)

In `background/li15Worker.js` `salesNavTick`, before step 3 of section 3:

1. Read the signed-in member with the existing tab op `{ action: 'OMNIVYRA_LI15_OP', op: 'read_member' }` on the open
   LinkedIn tab(s) (as `bindAccount` does) **in this tick**. Record `readAt = performance.now()` (monotonic) when the
   answer arrives.
2. Exactly one valid `acting_member_urn` -> send it as `attestedMemberId` (never the stored `omnivyra_li15_bound_member`
   value) plus `attestation: { source: 'linkedin_tab', observedAgeMs: Math.round(performance.now() - readAt) }`
   (an integer computed at send time, so the client's wall clock does not matter). Exactly these two keys.
3. No tab, no readable member, or more than one member -> send the `/next` WITHOUT `attestedMemberId` and without
   `attestation`. The server pauses the run `auth_expired` and nothing is reserved. Never substitute the stored member.
4. A different member than the stored binding -> send what the tab says; the server closes `refused/member_mismatch`.
5. On `{ command: 'paused', status: 'auth_expired' }` stop the tick, hold no page, show the sign-in prompt.
6. `/pages` keeps sending `attestedMemberId` as today (the page's own member check, section 2.2); no `attestation` there.

Implemented on the local extension branch `ext/attest-live-tab-20261129` (from 20d307be6; tests
`tests/attest.live-tab.test.js`): the `/next` body carries the tab-read member and an integer `observedAgeMs`; a failed
`read_member` sends no `attestedMemberId` and extracts nothing; the stored binding is never sent as `attestedMemberId`.

### 12.3 Default, rollback and activation order (Round 4 follow-up, Control Tower)

- **Default: REQUIRED, fail-safe.** `SALESNAV_EXTENSION_ATTESTATION_REQUIRED` makes the `attestation` object mandatory
  unless it is EXACTLY `false`. Unset, empty, `true`, `FALSE`, `0`, any other value, or an env read that throws:
  required. A refusal pauses the run `auth_expired/logged_out` (resumable, NOT failed), writes no reservation and spends
  no cap; the `{ command: 'paused', status: 'auth_expired' }` answer tells the client to prompt sign-in.
- **Rollback: set the env to exactly `false`** - an `attestedMemberId` present in this request (matching) is then
  accepted without the object (a sent object is still validated). That is the ONLY rollback of this gate. Rolling back
  never re-enables plaintext session storage or any other earlier storage path.
- **Effect on released lease builds** (1.0.1 RC, which attest the STORED member and send no `attestation`): every
  lease-managed run pauses `auth_expired` at its first `/next`, with nothing reserved, until the build implementing
  12.2 ships (extension branch `ext/attest-live-tab-20261129`).
- Order: ship that build (and make it the minimum, section 11) -> only then clear the extension legal switch.

### 12.4 Legacy runs (generation 0)

Unchanged and fail-safe: `attestedMemberId` absent or another member closes the run `refused/member_mismatch` before
anything is reserved (the pre-lease contract); the `attestation` object is not evaluated on them. Every run the
Control Tower creates is lease-managed from engine selection on, so legacy runs are only rows started by
pre-Control-Tower builds.
