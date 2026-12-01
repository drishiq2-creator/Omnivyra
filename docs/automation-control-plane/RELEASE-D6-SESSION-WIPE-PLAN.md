# D6: controlled plan for the RPA session wipe (20270315000010) (Agent F, round 4)

Written 2026-11-29 @ `69eefa570`. Plan only: nothing is applied, vacuumed, deleted or read from Production by it.
It supersedes `RELEASE-READINESS-PLAN.md` section 3 where they differ (section 7 below lists the corrections).

Evidence root `CL` = `C:/omnivyra-archive/programme-20261103/completion-20261108/`.

## 1. Sessions and tenants affected

| Fact | Evidence |
|---|---|
| 2026-11-10 D1 read: `rpa_sessions` holds **4 rows**, all legacy (not v1 envelope, not invalidated) | `CL/PROGRAMME-CLOSURE-EXECUTION-LOG.md` ("All 4 `rpa_sessions` rows are in legacy ... format"); evidence `CL/final-20261108/closure-r15-d1-pack-20261110/` (SHA256SUMS `9278fc05`) |
| 2026-11-10 07:00Z #17A containment: label read (read-only role) = 4 rows, **one organisation, the internal Omnivyra company**; platforms facebook, instagram, linkedin, twitter; last logins 2026-04-25..30; `expires_at` NULL | same log, "#17A RPA containment executed"; `CL/final-20261108/closure-r17-rpa-containment-20261110/17A-EXECUTION-RECORD.json` (+ `SHA256SUMS`, `run-17a.js`) |
| The scrub overwrote all 4 in place: `storage_state = {format: 'omnivyra.rpa_session.invalidated', reason: 'containment_17a', invalidated_at: now()}`, `account_tier = NULL`, `expires_at = now()`, **`updated_at = now()`** (07:00:26Z). Postcondition: total 4, unscrubbed 0 | `run-17a.js` statement B; log entry (c) |
| Independently verified by virality-05 (same cluster system identifier, no restart) | log, "#17A independently VERIFIED" |
| 08:15Z: R-1 REVOKE of client privileges on `rpa_sessions` / `rpa_retry_queue` | log, "R-1 APPLIED in production" |
| RPA login blocked (410) since PR #371 (`main` 50136d58a) | memory `project_four_session_coordination_20261110.md` |

**Expected effect of 010 on Production: 0 rows scrubbed, 0 audit rows.** The 4 markers are exactly the marker key
set 010 skips; 010's follow-up sets only `session_state = 'reauth_required'` and `reauth_reason = 'containment_17a'`
(F-R5). Proven locally on rows of that shape (`agentF-data-proof-run4-69eefa570.log`, 52/52). Customer tenants
affected: **none expected**. D4 Q7 proves it (with the threshold fix in section 2).

## 2. Pre-apply reads (D4 pack)

- **Q7 (corrected).** Expected: 4 rows, all `marker` / `containment_17a`, 1 org, `plaintext_key_rows = 0`,
  `not_expired_rows = 0`, envelope rows 0. **The current Q7 threshold is wrong:** `written_after_containment` compares
  `updated_at > '2026-11-10 07:00:00+00'`, but the containment itself set `updated_at` at 07:00:26Z, so the four marker
  rows would count as "written after containment" (4, not 0) and trigger a false "login block leaked" stop. The
  corrected query (D4 pack Q7) compares `updated_at` with the marker's own `invalidated_at` (written by the same
  statement) and with a threshold after the containment. Any genuine deviation still stops the plan (incident).
- **Q8** before and after the vacuum step (dead tuples, last (auto)vacuum, heap and TOAST).

## 3. Provider-side revocation (the real remedy)

**Recorded, contrary to the earlier "not recorded":** `CL/PROGRAMME-CLOSURE-EXECUTION-LOG.md`, section
"2026-11-10: owner confirmations (virality-83 session)": *"#17A complete: the owner signed out of all sessions on
Facebook, Instagram, LinkedIn and X. Password changes are deferred to production readiness."*

So the cookies in any copy (dead tuples, backups, WAL) were revoked at the provider on 2026-11-10. Residual: the
**password changes** for the four accounts were deferred "to production readiness" and no later record says they were
done (searched: `CL/**/*.md` for revocation / password rotation phrases; only test-account rotations found). Owner
item: rotate the four passwords before RPA activation, and record it.

## 4. Old dumps and backups

| Copy | Status | Evidence |
|---|---|---|
| Supabase physical backups | PITR **OFF**, 7 daily backups, **7-day retention** (read 2026-11-23). The last backup that could hold plaintext predates 2026-11-10 07:00:26Z, so it expired by about 2026-11-17 | memory `project_repo_transfer_and_prod_branching_20261123.md` ("PITR OFF on both ... 7 daily physical backups, 7-day retention"). Earlier, 2026-09-13: Free plan, 0 backups (`project_3ah_reconstruction_activation.md`) |
| WAL | no archive with PITR off; recycled by Supabase | as above |
| Local offsite archives `C:/omnivyra-archive/offsite-20261103..08` | 27 unencrypted `untracked.tar` members lists scanned **by name only** (no file opened): no `rpa-sessions/*`, `storage_state`, `*.dump`, `pg_dump`, `*.backup` member (2 hits are `scripts/purge-legacy-rpa-session-files.ts`, the purge tool). The `*.tar.gpg` archives are encrypted and were **not** checked | this round, `tar -tf` member names |
| Local legacy session files (`$RPA_SESSION_DIR` or `tmp/rpa-sessions`) on this laptop | none under `C:/virality` or any `C:/tmp/*` worktree (directory listing) | this round |
| Railway worker filesystem | ephemeral container (redeployed many times since 11-10) | release records R28 / 11-27 |

Owner checks still required: (a) dashboard Database > Backups shows no backup older than 2026-11-10 07:00:26Z;
(b) no manual `pg_dump` / logical export taken before that time exists anywhere (including inside the `.tar.gpg`
offsite archives, listable only with the owner's key: `gpg -d <file> | tar -t`); (c) run
`scripts/purge-legacy-rpa-session-files.ts` (dry run, then `--apply`) on any other host that ever ran the RPA routes.

## 5. Procedure

1. Owner approves D4 Q7 (corrected) and Q8; run; record "@ sha". Stop on any deviation (incident).
2. Owner approves the 010 apply (its own ask). Apply. Its postconditions RAISE on any shape problem.
3. Re-run Q7: expect the same 4 markers, now `session_state = 'reauth_required'`, `reauth_reason = 'containment_17a'`.
4. Owner runs `VACUUM (VERBOSE OFF) public.rpa_sessions;` (cannot run inside the migration transaction or through
   the Management API's wrapping transaction; use a direct session). For a 4-row table the owner may approve
   `VACUUM FULL public.rpa_sessions;` (ACCESS EXCLUSIVE for milliseconds; nothing reads it while login is blocked).
5. Re-run Q8: expect `n_dead_tup = 0` (heap and TOAST) and a fresh `last_vacuum`.
6. Record the backup expiry date (step 4 table) and the provider revocation (section 3) in the release record.

## 6. Secure deletion, reauthentication, keys, rollback

- **Secure deletion.** VACUUM makes dead-tuple space reusable but does not zero it; VACUUM FULL writes a new file and
  unlinks the old one; byte-level shredding is not available or provable on managed Supabase (storage encrypted at
  rest is the residual control). The effective control is the provider revocation (section 3), which already
  happened.
- **Reauthentication.** Only at RPA activation (`SESSION-STORE-ACTIVATION.md` items 1 to 13): each (org, platform,
  provider account) logs in once; platform health shows `reauth_required` until then, `unknown` if unreadable.
  facebook / instagram / twitter / reddit have no identity probe, so their restored sessions are refused even after
  login; only LinkedIn can be re-enabled first. No customer communication is needed if Q7 confirms one internal org.
- **Encryption key recovery.** Sessions are sealed with the shared ring (`ENCRYPTION_KEY` current,
  `ENCRYPTION_KEY_PREVIOUS` decrypt-only), the same key as OAuth tokens and credentials, so a rotation is
  programme-wide. Key loss for RPA = mark active rows `reauth_required` and log in again
  (`markRpaSessionReauthRequired`); **never restore a backup to recover a session**. Both runtimes need the identical
  ring (else every restore is `undecryptable` -> `reauth_required`, fail closed). Key escrow location: owner question.
- **Rollback safety (verified).** `rollbacks/rpa_tenant_session_store_rollback.sql` restores structure only: it never
  restores plaintext (none was copied), never re-grants client privileges, keeps the markers, and installs the
  validated `rpa_sessions_no_plaintext_chk` in the same transaction **before** dropping the at-rest CHECK (F-R1).
  Proven this round (data proof run 4): after the rollback a plaintext or unformatted `storage_state` is refused
  23514, a marker is admitted (control); chain run 10: rollback == pre-image except the documented kept items
  (REVOKE, the no-plaintext guard, the table comment F-R6). A re-apply swaps the interim guard for the at-rest CHECK.

## 7. Corrections to earlier documents

- `RELEASE-READINESS-PLAN.md` 3.7 and the ownership register's owner question "provider-side revocation of the 4
  internal sessions": **revocation is recorded** (section 3). Open is only the deferred password rotation.
- `D4-production-read-plan.md` Q7: threshold defect (section 2); corrected text in `D4-QUERY-APPROVAL-PACK.md`.
- The earlier "PITR OFF, 7-day" statement stands; its source is the 2026-11-23 audit memory, not a dashboard export
  in the repository.
