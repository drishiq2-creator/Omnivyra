# Release readiness plan: migrations and extension packages (Agent F, phase 1)

Status: **plan only.** Nothing was edited in `supabase/`, the extension manifests or the package config, and
nothing was built, replayed, published or run against Production. Prepared 2026-11-29 on
`wsF2/migration-release-20261129` (base `9b3315b4e`). Extension facts are read from
`git -C C:/tmp/ext-ws-20261128 show e94edbc:<path>`.

**Phase 3 status (2026-11-29, Agent F).** Nothing was published or applied to any shared database.
- **Server:** K3 timeouts were added in place to the programme files. 060 is written (D7). F-R1, F-R2, F-R5 and F-R7 are
  fixed. The registry is corrected. The full local PG17 replay plus the rollback chain R1 to R7, and the data proof on
  rows shaped like Production's, are recorded in `contracts/MIGRATION-GRAPH.md` section 10.
- **Extension:** branch `ext/agentF-release-20261129` @ `a62f9b6` (no remote). The bump is a ready patch,
  `docs/release/version-bump-1.5.3-1.0.1.patch`, **not applied**. It becomes the last commit after D's branch merges.
  The package proof PASSES (deterministic double build, permissions identical to the released `a75ba57`, manifests,
  byte identity, no secrets). The matrix, activation order and retirement plan are in
  `docs/release/RELEASE-CANDIDATE-1.5.3-1.0.1.md`.

Companion documents:
- `contracts/MIGRATION-GRAPH.md`: applied status, dependency graph, apply and rollback order, 060 design,
  compatibility matrix.
- `D4-production-read-plan.md` Q7 to Q11: the count-only Production reads this plan needs (not executed).
- The extension repo's `docs/EXTENSION-ROLLOUT-PLAN.md` (Agent C, e94edbc) and this repo's
  `SESSION-STORE-ACTIVATION.md`. This plan builds on both and does not repeat them.

## 1. D5: release-candidate versions (LinkedIn Engagement 1.5.3, Sales Navigator 1.0.1)

### 1.1 Facts at e94edbc

| | Engagement | Sales Navigator |
|---|---|---|
| `tools/package-config.json` version | 1.5.2 (= released line `a75ba57`) | 1.0.0 (= released line) |
| Name | Omnivyra for LinkedIn | Omnivyra Sales Navigator |
| `product` (rewritten into `shared/product.js`) | `linkedin_engagement` | `salesnav` |
| Production listing id | `khlballmijciomdbigljpafliajdekbg` | none (`null`), so a **new** Web Store item and a new id |
| `permissions` (inherited from root `manifest.json`) | storage, alarms, tabs | storage, alarms, tabs |
| `host_permissions` | `*://*.linkedin.com/*`, omnivyra.com, www.omnivyra.com | `https://www.linkedin.com/sales/*`, `https://www.linkedin.com/in/*`, the same omnivyra.com origins |
| Root `manifest.json` | 1.5.1, the combined owner test build. Never published; the split builds override the version | same |

The server needs no extension id allowlist (no server code names a `chrome-extension://` id), so a new Sales
Navigator id needs no server change.

### 1.2 Steps (phase 2 unless marked otherwise; every distribution step is its own owner approval)

1. **Branch.** Create `ext/agentF-release-20261129` in the clone. Do not switch `C:/tmp/ext-ws-20261128` while
   Agent D's worktree `C:/tmp/ext-wsD` (`ext/agentD-heartbeat-20261129`) is live. The release-candidate sha must
   contain D's heartbeat changes, so **the version bump is the LAST commit on top of the merged extension work**
   (C completion + D heartbeat + anything E needs). Bumping first and merging later gives two different builds
   the same number, which is the exact defect the bump exists to prevent.
2. **Version bump.** Only `tools/package-config.json`: `linkedin.version` 1.5.2 to **1.5.3**, `salesnav.version`
   1.0.0 to **1.0.1**. Leave the root `manifest.json` at 1.5.1 (combined test build). Do **not** add a
   `version_name`.
3. **Manifest validation.** Build both packages from an **LF archive** (`git -c core.autocrlf=false archive <sha>`),
   never from the Windows working tree. Then check:
   - `manifest_version` 3; the version parses as Chrome's format (1 to 4 integers, each 0..65535, no leading zero:
     the same rule as the server's `parseExtensionVersion`);
   - no `key` in `--release` builds; no `update_url`;
   - every file named by the manifest, the worker's `importScripts` and `popup.html` exists (`build_packages.js`
     already throws on a missing one);
   - the Sales Navigator package does **not** contain `core/commandProcessor.js`, `platforms/linkedin/index.js` or
     `content_scripts/main.js`;
   - the built `shared/product.js` carries the right `PRODUCT` and `PRODUCTION_EXTENSION_ID` (null for Sales
     Navigator).
4. **Build validation.** `node tools/build_packages.js` (dev) and `--release` from the export. Then run the
   extension's own light tests that cover packaging (`tests/split.packages.test.js`,
   `tests/agentC.package-split.test.js`, `tests/agentC.version-header.test.js`), plain node only, when memory allows.
   The version-header test must show both built packages sending `X-Omnivyra-Extension-Version: 1.5.3` / `1.0.1`.
5. **Package integrity.** Run `python -I tools/package_split.py --sha <sha> --out <new dir outside C:/tmp/ext-test-builds
   and C:/omnivyra-extension> --min-version linkedin=1.5.2 --min-version salesnav=1.0.0`. It refuses unless each
   version is strictly greater than the minimum. It writes deterministic zips, `.zip.sha256`, per-file
   `.files.sha256` and `packages.json`. Then:
   - run it **twice** from the same sha and compare the zip hashes (determinism);
   - every packaged file except `manifest.json` and `shared/product.js` is byte-identical to the blob at `<sha>`;
   - scan for secrets: no `.env`, no key material, no service-role JWT or private-key pattern;
   - archive the bundle in `C:/omnivyra-archive/extension-backup` (standing rule after every extension commit).
6. **Permission review** (an upgrade must not prompt). Compare `permissions`, `host_permissions`, `content_scripts[].matches`
   / `exclude_matches`, and the absence of `optional_permissions` / `externally_connectable` between the released
   zip (a75ba57) and the candidate. **They must be identical.** A new permission warning disables the extension
   on auto-update until the user accepts. `tabs` is used (`serviceWorker.js` `chrome.tabs.query/get/update/sendMessage`).
   Keeping it is a no-op for upgrades. Dropping it from the Sales Navigator package is a possible later reduction.
   It is not part of this patch release.
7. **Upgrade compatibility.**
   - `chrome.storage.local` keys written by 1.5.2 / 1.0.0 must still be read by 1.5.3 / 1.0.1. Diff
     `shared/persistentStore.js` and `storage/storageManager.js` between a75ba57 and the sha. Removed or renamed keys
     need a read-old fallback.
   - The session token survives the update (the store is kept), so no re-pair is needed **for the update itself**.
     A Sales Navigator re-pair is needed **after the integration server deploy** (MIGRATION-GRAPH section 8).
   - Load the 1.5.2 unpacked install, then update it in place to the 1.5.3 build (same dev key, same id), and check
     the popup state, pairing, one approved engagement reply (internal admin accounts only, owner-run), and that no
     write is retried after a TIMEOUT.
8. **Rollback.** Web Store versions only go up. A rollback is the previous code published as **1.5.4** (that is
   `a75ba57` code, which brings R-1 back). Prefer a forward fix. Unpacked installs roll back from
   `C:/omnivyra-archive/extension-backup`. Sales Navigator has no listing, so there is nothing to roll back while
   the legal stop holds. The server rolls back independently: the new builds work on S0 (matrix).
   Reserve 1.5.4 / 1.0.2 for this purpose; do not burn them on routine changes.
9. **Minimum-version enforcement (server switches exist, OFF):**
   `backend/services/extensionVersionPolicy.ts`. Each switch is enabled only by the exact string `'true'`:
   - `SALESNAV_EXTENSION_MIN_VERSION_ENFORCED` (threshold `SALESNAV_EXTENSION_MIN_VERSION`, default **1.0.1**):
     lease-managed Sales Navigator operations from older or unversioned builds are refused 409
     `EXTENSION_UPGRADE_REQUIRED`. Legacy runs and stop calls are never refused.
   - `ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED` (threshold default **1.5.3**): write commands are handed only
     to builds at or above it, and a withheld row stays unclaimed. Reads are unchanged.
   - The defaults already equal the D5 versions. **Do not change the thresholds.** A bad threshold falls back to the
     default, never to "no minimum".
   - Turn-on order: (a) the integration server is deployed (S1), (b) the new builds are distributed, (c) telemetry
     shows released builds gone (action-result reports by version, Sales Navigator calls with or without
     `leaseInstance`), (d) old installs are told to update, (e) switch on Sales Navigator first (internal only
     today), then Engagement. Each switch flip is an owner action on the runtime environment. Agent F never touches
     env values.
   - Switch-off is the rollback: an unset or non-`'true'` value restores the current behaviour immediately.
10. **Existing session compatibility.**
    - Engagement sessions redeemed on S0 carry no product and keep pre-split behaviour on S1.
    - Sales Navigator sessions redeemed on S0 carry no product, so on S1 the Control Tower never selects the extension.
      **Re-pair is required** (communicate it in step 11).
    - 314-010 moves claim codes and request nonces to Postgres. In-memory nonces and claim codes in flight at the
      deploy are lost: a pairing in progress fails once and the user retries. Existing session tokens are unaffected.
    - D4 Q11 sizes this (live sessions by product state).
11. **Old-extension retirement.**
    - The combined 1.5.1 build: owner test only. Remove it from internal machines after 1.5.3 is verified.
    - The Engagement 1.5.2 line: superseded by 1.5.3 through Web Store auto-update; enforcement step 9 ends its
      writes.
    - Sales Navigator 1.0.0: unpacked internal installs only. Replace them with 1.0.1 unpacked, then enforce.
    - The legacy run window (`lease_generation = 0`) closes when the released Sales Navigator builds are gone and no
      unclaimed legacy run remains (Q10 counts open runs). Then remove the legacy branch in `loop.ts` (a server change,
      Agent B/A scope, not F).
    - Users: a release note plus the popup's server error text ("update required") before enforcement.
      `start_new_dm` stays off and `SALESNAV_EXTENSION_LEGAL_CLEARED` stays unset throughout.

## 2. D7: 073 status-code NULL hole

The full analysis and the proposed SQL are in `contracts/MIGRATION-GRAPH.md` section 5. In short:
- NULL passes the 073 CHECK (and 020's re-created one) for all **nine** code-requiring statuses. Only `queued` and
  `running` legitimately carry no code.
- Every application writer and every SQL function already refuses NULL (they are listed with file:line), so the
  expected Production violator count is 0. Q10 proves it.
- The fix is 20270315000060, a **separate** CHECK `status IN ('queued','running') OR status_code IS NOT NULL`, added
  NOT VALID and validated in-file only when nothing violates it. 073 is untouched, the 020 interaction is safe, no
  placeholder code is invented, and the rollback is a plain DROP CONSTRAINT.
- Remediation of any violator is per row, from evidence, as an owner-approved data correction. Otherwise the row
  stays grandfathered and the constraint NOT VALID. Splitting the VALIDATE needs a second version
  (20270315000061 proposed; not allocated).

## 3. D6: plaintext RPA session wipe (20270315000010)

### 3.1 What the migration does to existing data
On first apply, every row that is not an active bound envelope and not already a content-free marker is
overwritten **in place** with `{format: 'omnivyra.rpa_session.invalidated', reason, invalidated_at}`, with
`session_state = 'reauth_required'`. One `audit_events` row is written per (org, platform, reason) with a count
only. Plaintext is never decrypted, copied or logged.

### 3.2 Affected sessions and tenants (expected, to be proven by Q7)
- The 2026-11-10 D1 catalog read found **4 rows, all for the internal Omnivyra company** (facebook, instagram,
  linkedin, twitter), all legacy plaintext.
- The 17A containment the same day (07:00Z) **already overwrote all 4** with the marker
  `{format: 'omnivyra.rpa_session.invalidated', reason: 'containment_17a', invalidated_at}`. That shape is exactly
  the marker key set 010 skips, so 010 scrubs **0** rows and writes **0** audit rows for them. Its follow-up
  UPDATE only sets `session_state` / `reauth_reason` (see MIGRATION-GRAPH F-R5).
- RPA login has been blocked (410, PR #371) since 2026-11-10, so no new row should exist. Q7 proves it: the
  expected result is total 4, markers 4, plaintext-key rows 0, envelope rows 0, rows updated after
  2026-11-10T07:00Z 0, one org.
- **If Q7 differs** (any `other`/plaintext row, more orgs, or updates after containment), stop. That means the
  login block leaked, and it is an incident, not a migration detail. 010 would still scrub such rows correctly.

### 3.3 Reauthentication requirements
- No customer tenant is expected to be affected (Q7). The Omnivyra internal account re-logs in **only** when RPA
  is reactivated, which also needs all of `SESSION-STORE-ACTIVATION.md` items 1 to 13.
- After reactivation, each (org, platform, provider account) logs in once. Platform health shows
  `reauth_required` until then, and `unknown` if the store cannot be read.
- facebook, instagram, twitter and reddit have no identity probe, so their restored sessions are refused even
  after re-login (activation item 1). Re-login is useful only for LinkedIn until those probes exist.

### 3.4 Customer communication
- If Q7 confirms one internal org: **no external customer communication is needed.** Record an internal note
  (owner and ops) that the four internal sessions were invalidated on 2026-11-10 and will need a fresh login at
  RPA activation.
- If Q7 shows customer orgs: before the apply, notify each affected company admin. Draft: "Your saved browser
  automation logins for <platform> were stored in a format we no longer accept. We have removed them; nothing was
  read or copied. Please reconnect when browser automation is re-enabled for your account." Do not name the
  storage defect publicly. The legal and security owner decides whether a breach-notification assessment is needed:
  plaintext cookies were readable by `anon` until R-1 on 2026-11-10 08:15Z (the D1 finding).

### 3.5 Backup retention and plaintext expiry
- Production has PITR OFF and 7 daily physical backups with 7-day retention (as read 2026-11-23). The last
  backup that could hold the plaintext was taken before 2026-11-10 07:00Z, so **it expired by about 2026-11-17**.
  **Verify** (owner, dashboard: Database, Backups) that no backup older than 2026-11-10 07:00Z exists, and that no
  manual or logical dump, `pg_dump` file or offsite copy taken before that time exists. The 2026-11-03/04 offsite
  folders in `C:/omnivyra-archive` must be checked **by the owner, by file listing**, for any database dump. Agent F
  does not open them.
- Locally purge the legacy plaintext session files (`scripts/purge-legacy-rpa-session-files.ts`, activation item
  6) on every host that ran the RPA routes or worker.
- WAL: managed by Supabase and recycled. With PITR off there is no WAL archive retention to wait for. Treat WAL
  as gone once the 7-day window has passed, with Supabase's statement as the evidence.
- 010's own apply creates no new plaintext copy (Q7 expects 0 rows rewritten).

### 3.6 Rollback implications
- The rollback restores **structure only**. It never restores plaintext (none was copied) and never re-grants
  client privileges. Verified by reading `rollbacks/rpa_tenant_session_store_rollback.sql`.
- **But it re-opens plaintext storage**: it drops `rpa_sessions_at_rest_chk` and adds nothing in its place, so a
  writer could store cookies again with no database refusal. Phase 2 fix (F-R1): the rollback installs a
  validated `rpa_sessions_no_plaintext_chk` (format must be v1 envelope or a marker; no `cookies`/`origins` key).
  The rule "older code must not be redeployed while login is enabled" then has a database backstop.
- The rollback's marker deletion only removes provably content-free rows that share an (org, platform) pair with
  another row. It refuses with several envelopes per pair.

### 3.7 Secure deletion verification
- PostgreSQL MVCC keeps the pre-scrub tuple as a dead tuple until VACUUM reclaims it. **VACUUM marks the space
  reusable but does not zero it**. `VACUUM FULL` rewrites the table into a new file and unlinks the old one, which
  leaves the old file's blocks to the storage layer. On managed Supabase no byte-level shredding is available or
  provable. Supabase encrypts storage at rest (their statement), and that is the residual control.
- Steps:
  - Q8 before the apply: `n_dead_tup`, `last_vacuum` / `last_autovacuum` (heap and TOAST), relation sizes. If the
    last (auto)vacuum is after 2026-11-10 07:00Z and `n_dead_tup` is 0, the containment's dead tuples have already
    been reclaimed.
  - After the 010 apply, the owner runs `VACUUM (VERBOSE OFF) public.rpa_sessions;`, which is as the migration
    header says.
  - For a 4-row table, the owner may also approve `VACUUM FULL public.rpa_sessions;`. Its ACCESS EXCLUSIVE lock is
    held for milliseconds on 4 rows, and nothing reads the table while login is blocked. Then re-run Q8: expect
    `n_dead_tup = 0` and a recent `last_vacuum`.
- **The real remediation for leaked cookies is revocation at the source**: the provider sessions behind those 4
  rows logged out or invalidated (for example LinkedIn "sign out of all sessions", or a password change). Posture A
  on 2026-11-10 said "owner revokes sessions at source", but whether that was done is **not recorded**. [Round 4 correction: it IS recorded - the owner signed out of all sessions on Facebook, Instagram, LinkedIn and X on 2026-11-10; password changes deferred. See `RELEASE-D6-SESSION-WIPE-PLAN.md` section 3.] This is an
  open question for the owner.

### 3.8 Key ring and encryption recovery
- Sessions are sealed with the shared ring (`backend/auth/encryptionKeyRing.ts`): `ENCRYPTION_KEY` is current,
  and `ENCRYPTION_KEY_PREVIOUS` is a decrypt-only list. The writer still emits the legacy
  `iv:tag:data` form, and the key id is recorded in `rpa_sessions.encryption_key_id`.
- **The same key protects OAuth tokens and credentials** (`tokenStore`, `credentialEncryption`, `oauthState`), so
  any rotation is a programme-wide event, not an RPA one.
- Both runtimes (web saves, worker restores) need the identical ring. A mismatch makes every restore
  `undecryptable` and moves the row to `reauth_required` (fail-closed, no data loss).
- Rotation: add the old key to `ENCRYPTION_KEY_PREVIOUS`, set the new `ENCRYPTION_KEY` in both runtimes, then
  re-seal rows whose `encryption_key_id` is the old id. Re-sealing is a future tool; today a re-login does it.
  Drop the old key only when no row names it (a count-only query by `encryption_key_id`, to be added to D4 when
  rotation is planned).
- Key loss: RPA sessions are **re-creatable**, so recovery is "mark all active rows `reauth_required` and log in
  again" (`markRpaSessionReauthRequired`). Never restore a backup to recover a session. The OAuth and credential
  impact of key loss is out of this plan's scope; flag it to the key owner.
- Key escrow and backup is an owner question (where the production key is held besides the runtime env). Agent F
  never reads env files.

## 4. Migration programme gates (summary)

Before each apply ask:
1. registry corrected (MIGRATION-GRAPH section 6);
2. replay plus the rollback round trip R1 to R7 green on local PG17 or CI real-schema;
3. the relevant D4 reads approved, run and recorded "@ sha";
4. deploy order respected (314-010 and 020 **before** the integration web deploy);
5. each apply is a separate owner approval, broadcast to all sessions.

## 5. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| K1 | Integration web deploy before 314-010: **every signed extension call 503** (both packages, released builds too) | high (outage) | apply 314-010 first. Add a predeploy check that the four handshake functions exist |
| K2 | Deploy before 020: Sales Navigator (live for Omnivyra) fails closed | high (outage of a live feature) | apply 020 first. The same predeploy check covers the lease RPCs |
| K3 | 020 and 060 ALTER a live table; there is no `lock_timeout` | medium | F-R3: `SET LOCAL lock_timeout`. Q9/Q10 size the table |
| K4 | The 010 rollback re-opens plaintext storage | medium (safety) | F-R1 |
| K5 | A version bump before the extension merges gives two builds one number | medium | bump as the last commit; `package_split.py --min-version` |
| K6 | New permissions disable the extension on auto-update | medium | permission diff (1.2 step 6) must be empty |
| K7 | Sales Navigator sessions from S0 carry no product, so the extension is never selected after S1 | low (functional) | re-pair communication; Q11 |
| K8 | Leaked plaintext cookies still valid at the provider | unknown | owner confirms source revocation (3.7) |
| K9 | A pre-2026-11-10 dump or offsite copy holds plaintext | unknown | owner file-listing check (3.5) |
| K10 | Stale "never applied" header in 073 and stale registry entries mislead a reviewer | low | registry fix (MIGRATION-GRAPH section 6). The 073 header cannot be edited (rule) |

## 6. Open questions for the owner / Control Tower

1. [Answered by the record, round 4: yes, sign-out of all sessions on 2026-11-10; open = the deferred password rotation.] Was the LinkedIn (and other) provider session behind the 4 internal rows revoked at the source after
   2026-11-10?
2. Does any database dump or offsite copy taken before 2026-11-10 07:00Z exist outside Supabase's 7-day backups?
3. Which Engagement version is live on the Web Store listing `khlballmijciomdbigljpafliajdekbg` today: 1.5.2
   or older? This sets `--min-version linkedin=`.
4. Approve D4 Q7 to Q11 (count-only). Q10 decides whether 060 validates in-file or needs 20270315000061.
5. Allocate 20270315000061 for a separate VALIDATE, if Q10 shows violators or a large table?
6. The registry entries for 073/074/075 belong to cb (releases). Is Agent F allowed to mark them `merged`/applied?
7. Is F-R5 (allowing digits in `reauth_reason` to keep `containment_17a`) wanted, or should the column normalise
   to `invalidated`?
