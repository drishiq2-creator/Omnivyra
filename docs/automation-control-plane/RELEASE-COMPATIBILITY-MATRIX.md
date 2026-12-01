# Release compatibility matrix: migrations x extension builds x server builds (Agent F, round 4)

Written 2026-11-29 @ `69eefa570` (local, `wsF3/release-assurance-20261129`). **Repository evidence only**: no
Production, Vercel, Railway or Supabase read was made for this file. Nothing is applied, deployed or switched by it.

## 1. The states compared

| Id | What | Evidence |
|---|---|---|
| **EXT-R** | Released extension line `a75ba57`: Engagement **1.5.2**, Sales Navigator **1.0.0** | `git -C C:/tmp/ext-ws-20261128 show src/feat/split-packages-20261122:tools/package-config.json` (branch tip = `a75ba57`): `linkedin.version` 1.5.2, `salesnav.version` 1.0.0. Engagement listing id `khlballmijciomdbigljpafliajdekbg`; Sales Navigator has no listing (`production_extension_id: null`), internal unpacked only |
| **EXT-RC** | Release candidate `20d307be6` (`ext/rc-1.5.3-1.0.1-20261129`): **1.5.3 / 1.0.1** | `git show 20d307be6:tools/package-config.json` lines 8 and 27; `a75ba57` is an ancestor |
| **API-P** | Production web (Vercel `dpl_E55G...`) = `main` **4a957d29e** | release record `salesnav-golive/round28/CT-ROUND28-FINAL-RELEASE-REPORT.md`; memory `project_r28_release_20261127.md`. `d9d047ae8` (#472-#475) was NOT deployed to the web (`project_social_engagement_audit_20261127.md`: "No Vercel deploy"; staged `dpl_As4g` not promoted). `git diff 4a957d29e d9d047ae8` touches no Sales Navigator, extension-route or handshake file |
| **WRK-P** | Production worker (Railway) = `main` **d9d047ae8** (deployment `6b17aa71`) | same memory record "RELEASED 11-27 ... #475 d9d047ae8 (6b17aa71)"; a merge to `main` redeploys the worker (`project_prod_access_facts_20261110.md`) |
| **CAND** | Integration candidate `69eefa570` (web and worker from one tree) | this branch |
| **ENF** | Minimum-version enforcement ON: `SALESNAV_EXTENSION_MIN_VERSION_ENFORCED` / `ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED` exactly `'true'` (thresholds default 1.0.1 / 1.5.3, `extensionVersionPolicy.ts:17-27`). Absent from API-P (the file does not exist at `d9d047ae8`) |

Applied in Production today: 073/074/075 (+ everything before them). **None of the 12 programme migrations.**

## 2. Matrix

Legend: OK = works as today; LEGACY = works on the pre-split / pre-lease path; FC = fails closed (refusal, nothing
written or sent); OUTAGE = fails closed for every caller of a live feature; n/a = not reachable.

### 2.1 Server build x schema (what each server needs)

| Migration | API-P / WRK-P (today's code) on schema WITH the migration | CAND code on schema WITHOUT the migration | CAND with it |
|---|---|---|---|
| 314-010 handshake store | OK (new tables unused; in-memory nonces `extensionSessionService.ts@d9d047ae8:104`) | **OUTAGE: every signed extension call 503 `REPLAY_STORE_UNAVAILABLE`** (`extensionSessionService.ts:196-198`), pairing fails | OK |
| 020 lease + fencing | OK (new nullable columns; fence trigger acts only on lease holders; legacy writers keep generation 0) | **OUTAGE of every Sales Navigator run read** (`store.ts:256-262`, 42703) | OK |
| 040 claims | OK (unused) | FC: community-AI sends and extension write hand-outs `blocked` (nothing sent, re-executable; W-9) | OK |
| 060 code required | OK (every writer at `d9d047ae8` already refuses NULL, MIGRATION-GRAPH section 5) | OK (no code dependency) | OK |
| 080 submission identity | OK (nullable columns; API-P never names them) | OK for key-less runs; a keyed submission refuses `idempotency_unavailable` (`store.ts:225-230`) | OK |
| 030 product | OK | tolerated: product unknown, extension never selected for Sales Navigator | OK |
| 010 session store | API-P writes **plaintext** `storage_state`: refused 23514 by `rpa_sessions_at_rest_chk`, but RPA login is 410 on API-P (owner #17), so unreachable | FC (RPA blocked) | FC until activation |
| 314-001 retry claim | OK (unused) | FC (RPA retry flush; RPA disabled) | OK |
| 315-001 reaper | the worker's reaper cron gets the new body: never fails a claimed dispatch (intended) | old body keeps R2 mislabelling | OK |
| 110 outreach safeguard (Agent D) | OK (new objects; API-P/WRK-P never read them) | switch `OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED` unset/not `'true'`: **no read at all** (`checkOutreachSafeguard` returns `ENFORCEMENT_OFF` first, `outreachSafeguard.ts:154`), so no effect. Switch `'true'` + migration missing: **every governed DM is refused `OUTREACH_SAFEGUARD_UNAVAILABLE`** (fail closed, nothing sent) | OK; with the switch on, per-recipient dedup / frequency limits apply |
| TPIG 001..003 | OK (supersets of today's CHECKs) | `TPIG_ENFORCEMENT_MODE` off: nothing read; the Control Plane stays closed for Sales Navigator | needed before `observe`/`enforce` |

Consequence: **today's Production code tolerates every programme migration** (apply-before-deploy is safe), and the
candidate does **not** tolerate the absence of 314-010, 020 or 040. So the order is always *migrations first*.

### 2.2 Extension build x server state

S0 = API-P/WRK-P on today's schema. S1 = CAND with 314-010, 040, 020, 060, 080 (+030) applied. S1-bad = CAND without
314-010 or 020. S2 = S1 + ENF.

| Build | S0 (today) | S1 | S1-bad | S2 (enforcement on) |
|---|---|---|---|---|
| Engagement 1.5.2 (installed, Web Store) | OK | OK; uncertain results stored `OUTCOME_UNKNOWN`; session has no product (legacy, no re-pair) | **OUTAGE** (503 on every signed call) | reads OK; **write commands withheld** (`version_missing`/below 1.5.3), rows stay unclaimed |
| Engagement 1.5.3 (RC) | OK (1.4 route, header ignored) | OK | **OUTAGE** | OK |
| Sales Navigator 1.0.0 (internal unpacked) | legal stop (section 4 of `RELEASE-SALESNAV-LEGAL-STATE.md`) | legal stop; if ever cleared: legacy runs only, `LEASE_REQUIRED` on lease-managed runs | **OUTAGE** (503) + run reads fail | lease-managed operations 409 `EXTENSION_UPGRADE_REQUIRED`; legacy runs and stop calls allowed |
| Sales Navigator 1.0.1 (RC) | legal stop; on S0 `/lease` is absent, so it runs LEGACY (`li15Worker.js` claim answer `absent`) | legal stop; lease protocol 2.5 once cleared | **OUTAGE** | OK |
| Combined owner test build 1.5.1 | OK | LEGACY | **OUTAGE** | writes withheld |

Cross-cutting: Sales Navigator sessions redeemed on S0 carry no product, so after S1 the Control Plane never selects
the extension for them: **re-pair after S1** (D4 Q11 sizes it). Engagement sessions need no re-pair.

### 2.4 Strict live-tab attestation (round 4c): server wsA3 `db23c99ff` x Sales Navigator 1.0.1 / 1.0.2

Server: `wsA3/auth-eligibility-20261129` @ `db23c99ff` ("strict extension attestation is the fail-safe DEFAULT").
`providerAuthEvidence.extensionAttestationRequired` is **required unless `SALESNAV_EXTENSION_ATTESTATION_REQUIRED` is
exactly `'false'`** (unset, `''`, `'true'`, garbage or a throwing read all mean required). A **lease-managed** `/next`
that carries `attestedMemberId` but no fresh, well-formed `attestation` is refused before `decideNextPage`: the run
**pauses `auth_expired/logged_out`** (resumable, not failed), no reservation is written and no cap is spent; the answer
is the existing `{ command: 'paused', status: 'auth_expired' }`.
Extension: RC 2 `ext/rc-1.5.4-1.0.2-20261129` @ `9dc5569` = `e788c7b` (attest the LIVE tab member on /next, lease
protocol 12.2) + the version bump; RC 1 `20d307be6` (1.0.1) does not send `attestation`.

| Sales Navigator build | Server with `db23c99ff`, default (strict) | Same server, `SALESNAV_EXTENSION_ATTESTATION_REQUIRED='false'` |
|---|---|---|
| 1.0.0 (released line, legacy runs) | legacy runs (`lease_generation = 0`) are not lease-managed, so not affected by this rule; lease-managed runs are already `LEASE_REQUIRED` | same |
| **1.0.1** (RC 1) | **the first lease-managed `/next` pauses the run `auth_expired`: extraction is blocked** (fail-safe; nothing reserved or spent; the popup prompts sign-in, which cannot help because the build never attests) | works (pre-`db23c99ff` behaviour) |
| **1.0.2** (RC 2) | **works**: it attests the live tab member on `/next` | works |
| Engagement 1.5.2 / 1.5.3 / 1.5.4 | not affected (Sales Navigator routes only) | not affected |

- **Rollback** of the strict default = set the env to exactly `'false'` on the web runtime (owner action); it restores
  the previous acceptance at once and never restores plaintext session storage.
- **Release order: server first is safe.** While `SALESNAV_EXTENSION_LEGAL_CLEARED` is not `'true'` (recorded `false`
  since 2026-11-26, `RELEASE-SALESNAV-LEGAL-STATE.md`), no Sales Navigator run is created and `/next` closes on the legal
  gate before the attestation rule can matter, so deploying `db23c99ff` before 1.0.2 is distributed changes nothing for
  any user. Distribute 1.0.2 (internal unpacked; Sales Navigator has no Web Store listing) before the legal switch is
  ever cleared; until then 1.0.1 installs would pause at their first `/next`.
- Version note: RC 2 consumes **1.5.4 / 1.0.2**, the numbers `RELEASE-READINESS-PLAN.md` 1.2 step 8 had reserved for a
  rollback build. The rollback reserve moves to **1.5.5 / 1.0.3** (owner to confirm).
- Package proof (Agent F round 4c): two builds byte-identical (linkedin-1.5.4 `947a9cbf...1f34`, salesnav-1.0.2
  `73594c62...b490`); versus the RC 1 zips only `background/li15Worker.js`, `popupSalesNav.js` (e788c7b's two source
  files) and `manifest.json` (version only) changed; permissions identical to the released `a75ba57`.

### 2.3 Rollback and recovery

| Step to undo | How | Safe? | Data loss |
|---|---|---|---|
| CAND web deploy | Vercel re-promote `dpl_E55G...` (API-P) | yes: API-P tolerates every programme migration (2.1) | none |
| CAND worker deploy | Railway redeploy `6b17aa71` (WRK-P, d9d047ae8) | yes, same reason | none; open `usage_meter_claims` stay (settled later or by the sweep after re-deploy) |
| ENF switch | unset or any value but `'true'` | immediate | none |
| 080 | rollback file (refused unless run before 020's) | yes | submission identity of keyed runs |
| 060 | rollback file (DROP CONSTRAINT) | yes | none |
| 020 | rollback file; refuses while 080 applied or any run is `paused_engine_unavailable` (now including reconciled runs, e0846f1e8) | yes once those runs are resumed/cancelled | lease/fencing history columns |
| 040 | rollback file; refuses while any claim is reserved/held | yes once settled | claim history (the meter keeps consumed units) |
| 314-010 | rollback file | **only after the web is back on API-P** (CAND without it = OUTAGE) | in-flight pairings / nonces (retry) |
| 010 | rollback file | never restores plaintext (F-R1 guard verified: `rpa_sessions_no_plaintext_chk` validated in the same txn, local proof) | none (markers kept) |
| 073/074/075 | **never** (F-R4: drops all run history). Forward fix only | n/a | n/a |

Rollback order is the reverse of the apply order, and every code rollback goes **before** the schema rollback of
314-010/020/040.

## 3. The breaking dependencies and the exact deploy order

**Two facts make "before the web deploy" insufficient:**
1. A merge to `main` redeploys the Railway worker automatically (WRK-P record). The candidate worker runs the
   community-AI executor (needs 040), the reaper (315-001 optional) and, behind `SALESNAV_WORKER_DISPATCH_ENABLED`
   (default off, `workerDispatch/dispatchFlag.ts:7`), the Sales Navigator dispatcher (needs 020).
2. Vercel deploys are staged and promoted by hand (`--skip-domain` -> verify -> promote, R28 record), so the web can
   lag `main`.

So the gate is **before the merge to `main`**, not just before the web promote.

Exact order (each line is its own owner approval and broadcast):
1. Re-verify the Supabase dashboard (CI pack section 3): "Deploy to production" OFF on the production project.
2. D4 Q9, Q10 (and Q12 below) approved and run; results recorded "@ sha".
3. Apply **314-010**, then **040**, then **020**, then **060**, then **080** (030 any time; it is tolerated), and
   **110** (round 4d; independent of the others) if the merge carries the outreach-safeguard code.
   `OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED` stays unset until the owner decides; with it unset 110 is inert.
   Today's Production code keeps working after each (2.1, left column), so these can go days ahead of the merge.
4. Run the **deploy-readiness probe** (D4 Q12: all 15 required functions and the lease/submission columns exist).
   Any `false` -> stop.
5. Merge to `main` (worker redeploys). Smoke: worker health 200; no `EntitlementUnavailable` burst in logs.
6. Stage the web from the same sha, verify, promote. Smoke: one signed extension call answers 200 (not 503); a
   Sales Navigator `/status` answers the legal-stop body (not 500).
7. Distribute EXT-RC (Web Store 1.5.3; unpacked 1.0.1), then telemetry, then ENF (Sales Navigator first, then
   Engagement), per `RELEASE-READINESS-PLAN.md` section 1.2 step 9.

## 4. Recommendation: make the code tolerant where it is safe (report only; not implemented here)

These are proposals for the owners of the named files. Agent F does not own them in round 4.

| # | Dependency | Proposal | Fail-closed? | Non-breaking? |
|---|---|---|---|---|
| T-1 | 314-010 | In `extensionHandshakeStore.ts` `rpc()` (`:44-56`), distinguish **schema absent** (PostgREST `PGRST202` / SQL `42883` undefined function) from an outage. On schema absent only: fall back to the in-process nonce map and in-process claim codes that API-P runs today (`extensionSessionService.ts@d9d047ae8:104-166`), and emit a critical health metric `extension_handshake_store_absent` on every use. An outage (timeout, 5xx, any other code) stays 503. | yes for outages | yes: behaviour = Production today, never weaker |
| T-2 | 020 | In `store.ts` run reads (`:347`, `:646`, `:685`), on `missingColumnErr` (`:162`, the 080 pattern at `:225-230`) re-read with the 073 column list and present the run as LEGACY (generation 0, no lease, no engine selection). Every lease RPC, lease write and `page_submit_claimed_at` claim stays fail-closed (503 `LEASE_STORE_UNAVAILABLE`); lease-managed operations are refused. | yes for every write | yes: status / open / pause / close / cancel / UI keep working on 073 |
| T-3 | 040 | **Do not make tolerant.** It is the money/plan gate (owner rule: only safety/money/correct-sending hold a release). Keep `unavailable` = blocked; rely on the order and the probe. | yes | no (by design) |
| T-4 | all three | Add the deploy-readiness probe (D4 Q12) to `scripts/predeploy-check.js` as a required step for any deploy of a tree containing these files, failing the deploy (not the runtime) when an object is missing. This is the primary guard; T-1/T-2 are defence in depth. | n/a | n/a |

T-1 and T-2 each need a failing control (schema absent -> the legacy path; outage -> 503) and must not weaken any
current test.
