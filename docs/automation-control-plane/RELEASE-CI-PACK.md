# CI pack for the final candidate (Agent F, round 4)

Prepared 2026-11-29 @ `69eefa570`. **Nothing here was pushed, dispatched or changed.** Every push needs the owner's
explicit approval (push number + branch; it never carries over). `<FINAL_SHA>` is a placeholder: other agents may
still move the candidate. Repository: `drishiq2-creator/Omnivyra` (the `kulrashm-jpg` URL in local clones redirects;
push by explicit URL).

## 1. Before any push (local gates, on `<FINAL_SHA>`)

```bash
cd <final worktree> && git rev-parse HEAD                     # must print <FINAL_SHA>
git status --short                                             # must be empty
node scripts/check-migration-quality.js                       # expect "OK"; @69eefa570+F: 145 new valid, 0 violations
/c/tmp/tools/gitleaks-8.30.1/gitleaks.exe git --log-opts="origin/main..<FINAL_SHA>" --redact --no-banner .   # "no leaks found"
bash C:/omnivyra-archive/tools/reconcile-scope-check.sh . origin/main <FINAL_SHA>   # list every hit to virality-38
node scripts/typecheck-certification.js                       # under the C:/tmp/.omp-typecheck.lock loop; PASS, net-new 0
```

## 2. The ci-only push and the dispatches (exact commands; owner approval each)

The push uses an explicit refspec, so it creates one new remote branch and cannot touch `main` or set an upstream.

```bash
# PUSH (approval: "push N: ci-only/browser-runtime/rct-final-20261129 @ <FINAL_SHA>")
git push https://github.com/drishiq2-creator/Omnivyra.git <FINAL_SHA>:refs/heads/ci-only/browser-runtime/rct-final-20261129
```

That push alone triggers `browser-runtime-lifecycle.yml` (push filter `ci-only/browser-runtime/**`: synthetic
lifecycle soak + the `browser-security-adversarial` job). **The `browser-security-adversarial` job has never run**: it
triggers only on workflow dispatch and on pushes to `ci-only/browser-runtime/**`, and neither has happened. Since round 4b
(Agent E finding E-3, commit `884bec7cd`) it runs ten suites: the seven earlier ones plus `qaGMaliciousPageChromium`,
`rpaSessionIdentity` and `browserSecurityCiWorkflow` (local: the two workflow pin suites pass 12/12 with the edit). Its
first run on `<FINAL_SHA>` is therefore its first evidence. Then dispatch on the same ref:

```bash
R=drishiq2-creator/Omnivyra; B=ci-only/browser-runtime/rct-final-20261129
gh workflow run real-schema-ci.yml             --repo $R --ref $B
gh workflow run typecheck-certification.yml    --repo $R --ref $B
gh workflow run db-replay.yml                  --repo $R --ref $B
gh workflow run auth-integrity.yml             --repo $R --ref $B
gh workflow run pi-verification.yml            --repo $R --ref $B
gh workflow run platform-parity.yml            --repo $R --ref $B
gh workflow run snapshot-remediation-contracts.yml --repo $R --ref $B
gh workflow run campaign-generation-contracts.yml  --repo $R --ref $B
gh workflow run report-consistency.yml         --repo $R --ref $B
gh workflow run stability.yml                  --repo $R --ref $B
gh workflow run thread-runtime-observability.yml   --repo $R --ref $B
gh workflow run browser-runtime-lifecycle.yml  --repo $R --ref $B -f cycles=200   # only if the push run must be repeated
# watch (one watcher per run; report each verdict at once, including "green except by-design ack")
gh run list --repo $R --branch $B --limit 30 --json databaseId,workflowName,headSha,status,conclusion
gh run watch <run-id> --repo $R --exit-status
```

Every run must show `headSha == <FINAL_SHA>` (a measurement is about a sha). Not dispatchable (PR or `main` push
only): `secret-scan.yml`, `governance-verification.yml`, `typecheck-baseline.yml`. Their equivalents run locally
(section 1: gitleaks, the governance gate, `npm run typecheck:ci`), or through a draft PR, which is a separate owner
decision. Known baseline failure to expect and not to "fix" here: real-schema `r3comm_community_policy_scheduler`
positive control fails identically on `main` (memory `project_r30_salesnav_p0_20261127.md`).

**What the push does on Supabase** (`master-parallel-20261128/SUPABASE-GITHUB-INTEGRATION-BEHAVIOUR-20261128.md`):
with Automatic branching ON and "Supabase changes only" ON, a pushed branch whose `supabase/` differs from `main`
(this one carries 12 unapplied programme migrations) **creates a preview branch on BOTH connected projects** and runs
the migrations there on every pushed commit (data-less, billed, counts against the limit of 3; expected to fail on the
repo's duplicate versions). It does **not** touch Production data unless "Deploy to production" is ON and the push is
to `main`. Hence section 3 item 1 is a precondition of the push, not of the merge only.

Vercel: `vercel.json` sets `git.deploymentEnabled: false`, so the push creates no Vercel deployment unless a
dashboard setting overrides it (section 3 item 2).

## 3. Owner dashboard verification checklist (read-only checks; record value + time)

**Supabase, both projects** (production `klkiseupptzbecbxwrky`, E2E `lomndxmrpyudaegddpef`); last owner-verified
2026-11-23 (memory `project_repo_transfer_and_prod_branching_20261123.md`):
1. Integrations > GitHub: **Deploy to production = OFF** (was OFF 11-23). Must stay OFF until the migrations are
   applied by their own approvals.
2. **Production branch** = `main`.
3. **Automatic branching**: was ON (limit 3). Decide: OFF for the push (recommended, at least on E2E), or accept the
   preview branches (section 2).
4. **"Supabase changes only"**: was ON. Working directory `.`.
5. **Preview branches**: list existing ones; delete stale previews from earlier pushes (billed).
6. Database > Backups: PITR OFF, 7 daily backups (D6 plan section 4: confirm no backup older than 2026-11-10 07:00:26Z).

**Vercel, project `omnivyra`:**
1. Git: deployments disabled as in `vercel.json` (no automatic Preview or Production deployment from a push).
2. Settings > Build & Development: no **override** of the build / install / output command that differs from the repo
   (the R28 release used `--skip-domain` staging -> verify -> promote).
3. Environment: `SALESNAV_EXTENSION_LEGAL_CLEARED` unchanged (do not reveal the value; confirm "not modified since
   2026-11-26T06:53:19Z"); `TPIG_ENFORCEMENT_MODE` unset/`off`; both `*_MIN_VERSION_ENFORCED` unset;
   `SALESNAV_WORKER_DISPATCH_ENABLED` unset (worker).
4. Current Production deployment = `dpl_E55G...` (rollback target `dpl_5nmF...`).

**Railway, worker service:**
1. Deploys **only from `main`** (source branch = `main`; a merge to `main` redeploys the worker); "wait for CI"
   setting recorded.
2. **PR environments OFF** (otherwise a PR from the ci-only branch could deploy a worker with Production variables).
3. **SIGTERM -> SIGKILL grace (draining/teardown seconds) >= 110 s**, and `WORKER_DRAIN_TIMEOUT_MS >= 100000` on the
   service. Repo facts: `railway.json` sets no `drainingSeconds`, so the dashboard value governs; `WORKER_DRAIN_TIMEOUT_MS`
   accepts 1000-120000, default **15000** (`backend/workers/workerShutdown.ts:10,74`). With the default, a Sales
   Navigator read in flight at a redeploy ends `unknown/response_lost` (A-Q5). The grace must exceed the drain timeout
   or the drain is cut by SIGKILL.
4. `numReplicas` = 1 (`railway.json`); the dispatcher assumes a single replica (A-Q2).
5. Current deployment `6b17aa71` (d9d047ae8) recorded as the rollback target.

## 4. virality-38's reconcile branch CI: independent evidence vs duplication

Facts (repo + memory `project_social_engagement_audit_20261127.md`):
- virality-38's local `integration/reconcile-gi07-ginew1-sn-20261128` @ `afa898fb8` = `main` + #476 (GI-07 tini,
  `8bd419280`, run 46067276601 PASS on the **real** worker image) + #480 (GI-NEW-1 signal ownership, local `771ac1055`)
  + the SN line at `9b3315b4e`. Not pushed.
- The candidate `69eefa570` contains **none** of `8bd419280`, `771ac1055`, `f32f2cd9c`, `afa898fb8`, `c93b4fc58`
  (ancestry checked). It carries its **own** tini change (`143399cf7`) and `COPY lib/salesnav` (`eff386054`) in
  `Dockerfile.worker`, and 17 reconcile-scope files differ from `main` (scope check `d9d047ae8..69eefa570`), including
  `main.ts`, `browserLauncher.ts`, the six launch sites and the new launch site `browserSecurity/salesNavReaderSession.ts`.

Assessment:
- The reconcile CI is **independent evidence for #476/#480 on the real image**; it is not evidence for
  `9b3315b4e..69eefa570` (E's launch site, A's consumer registration, the round-3/4 fixes), and the candidate's
  synthetic `browser-runtime-lifecycle` run is not evidence for #476's real-image tini check.
- Running both on their current heads is **not** duplication: they test different trees. Duplication would be
  running the same worker-image check twice on the **same final tree**.
- The two tini implementations (`143399cf7` here, `8bd419280` in #476) **are** a duplication of code, to be resolved
  once at reconciliation (keep one; virality-38 owns `Dockerfile.worker`).
- Recommendation: `<FINAL_SHA>` should be the reconciled tree (candidate + #476 + #480, with G's rebase requirement:
  `salesNavReaderSession.ts` added to #480's launch inventory and wrapped in the signal-ownership helper). Run the
  real-image worker workflow from #476 **and** `browser-runtime-lifecycle.yml` once on that sha; keep the reconcile
  branch's earlier runs as corroboration, not as the release evidence.

## 5. Typecheck certification baseline (deliverable 6, for the record)

- Measured @ `69eefa570` (lock-held run, `C:/tmp/f3-logs/cert.log`): backend 0/0; backend-tests **146 / baseline 153**,
  coverage 2830/2830, **net-new 0, resolved 7**, PASS.
- The 7 resolved baselined identities (baseline locked 153 at `ed7652ae2`, 2026-10-23):
  - 5 x TS2339 in `backend/tests/integration/campaign_preemption_execution.test.ts` (`success`, `preemptedCampaignId`,
    `preemptedExecutionStatus`, `preemptedBlueprintStatus`, `logId` on `PreemptionAttemptResult`): fixed by
    `e7926bf0d` (2026-11-13, on `main`) - narrows the union to `ExecutePreemptionResult` after asserting
    `'success' in result`.
  - 1 x TS2322 in `backend/tests/integration/communityAiTestHarness.ts` (the `setHeader` mock signature): fixed by
    `2ed818789` (2026-11-20, on `main`).
  - 1 x TS2322 in `backend/tests/unit/onboard001rLifecycleAndReadiness.test.ts` (`JourneyStageView` fixture): fixed
    by `2b72c0864` (2026-11-28, candidate line only, not on `main`).
- Hence `main` alone should measure 147 (inferred from the attribution; not measured on `main` in this round), the
  candidate 146 (measured). The lowering is committed separately with the sanctioned
  command (`npm run typecheck:certification:baseline`), which regenerates the baseline and the fingerprint file
  together.
