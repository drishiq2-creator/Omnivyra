# Playwright worker: Linux browser soak plan

Status (2026-11-28, Workstream B): **prepared, not run.** Nothing here has run on Linux for the current code.
No CI run was triggered and nothing was pushed. Each run below needs the owner's approval (a push to a
`ci-only/browser-runtime/**` branch, or a manual dispatch).

RPA login stays disabled (`RPA_LOGIN_DISABLED = true`). The soak proves the browser *runtime* (launch, close,
force-kill, PID 1 reaping, restart). It does not prove that any automation is allowed to run.

## 1. What already exists

| Piece | Where | What it does |
|---|---|---|
| Harness | `scripts/browser-runtime/lifecycle-soak.js` | Plain node, run inside the built worker image. Pages are served on 127.0.0.1 by the harness. It samples `/proc` for live Chromium, zombies, tasks, RSS and `/dev/shm`. |
| Verdicts | `scripts/browser-runtime/compare-variants.js` | Fails only when a REQUIRED variant fails: `tini`, `docker-init`, `shm-small`. Writes `out/ab-verdict.json`. |
| Workflow | `.github/workflows/browser-runtime-lifecycle.yml` | Builds `Dockerfile.worker` unchanged, then runs 5 variants under `--network none --memory=3g --pids-limit=1024 --cpus=2`. Triggered by manual dispatch or a push to `ci-only/browser-runtime/**`, never by a PR or a push to main. Uses no secret. |
| Pins | `backend/tests/unit/browserRuntimeLifecycleWorkflow.test.ts` | Pins the triggers, no secret, `--network none`, the dead proxy plus the route allowlist, and tini as PID 1. |

Three guards keep the browser off the network:

- a dead proxy, 127.0.0.1:9;
- a `context.route` allowlist that admits 127.0.0.1 only;
- `--network none` on the container.

The `network` scenario is the red control. It shows that each guard blocks a request on its own.

## 2. Coverage against the current code

| Requirement | Scenario | Covers | Status |
|---|---|---|---|
| launch / close | `sequential` (200 cycles), `concurrent` (3 and 8 per round, 3 rounds), `contexts` (30 contexts on one browser) | `launchBrowser`, `releaseBrowserResources`, the registry draining to 0, no live Chromium left, no zombie growth | existed |
| close latency | `sequential` metrics `release_ms_max`, `release_ms_p95`, `release_over_2000ms` | How long page, context and browser close take, against the worker's `BROWSER_CLOSE_GRACE_MS` (2000 ms) before a force-kill | **added (B)** |
| force-kill of a HUNG browser | `forcekill`, 3 rounds | `SIGSTOP` the browser so `close()` cannot complete. `releaseBrowserResources(…, 2000)` must return `force_killed` through the `/proc` marker and the process-group SIGKILL, in under 10 s. The pid must be gone and the next launch must work. | **added (B)** |
| crash | `crash`, 5 rounds | An external SIGKILL of the browser is detected as `disconnected`. The release does not hang on the dead browser. The next launch works. | existed |
| tini / PID 1 | variants `tini` (image ENTRYPOINT), `docker-init`, `no-init` (experiment) | Orphaned Chromium children are reaped; zombie growth must be 0 | existed |
| graceful shutdown | `shutdown`, 3 children | A child mirrors `main.ts` (SIGTERM, then `closeAllBrowsers(2000)`, then exit 0). No orphan is left and the browser pid is gone. | existed |
| hard-exit backstop | `hardexit`, 2 children | A child whose browser is HUNG gets SIGTERM, calls `forceKillAllBrowsersSync()` and exits 0 (`main.ts` SEC-C6). No orphan, no zombie. | **added (B)** |
| restart | `hardexit` (a fresh child launches after the backstop exits), `shutdown` (3 child processes in turn), `crash` (relaunch after a kill) | A new worker process launches a browser and shuts down cleanly after the previous one died | **added (B)** for the post-backstop restart; the rest existed |
| /dev/shm | `shm-small` (required) and `shm-small-noflag` (experiment) | `--disable-dev-shm-usage` with a 16 MB `/dev/shm` and a heavy page | existed |

`forcekill` and `hardexit` are in the harness's default scenario list. The workflow's three main variants
(`no-init`, `tini`, `docker-init`) run the default list, so the new scenarios run there without a workflow
change. `forcekill` uses the compiled launcher, which the image has at
`dist/backend/services/browserRuntime/browserLauncher.js`.

**Not covered, and the reason:**

- **The Sales Navigator page read in the image.** The Playwright reader evaluates
  `lib/salesnav/salesNavPageReader.js` in the page. The production image copies only `dist/` and `templates/`, so
  the reader is not in the image. `createSalesNavPlaywrightReader` refuses with `RPA_SALESNAV_READER_MISSING`
  before any run is driven. Fixing this takes one line in `Dockerfile.worker`, which is another session's file:
  `COPY lib/salesnav ./lib/salesnav` in the production stage. The synthetic read is proven off-image instead (§4).
- **A restored session, a real login, or a real site.** Never in the soak (owner-run, activation prerequisite 9).

## 3. Exact commands

**Do not run these on the owner's laptop.** Docker Desktop is never started there (owner rule). Use either the CI
workflow or a disposable Linux host that already has Docker.

### 3a. CI (preferred) — needs owner approval for the push or the dispatch

```bash
# from a commit that contains this branch's harness change (local only today: wsB/playwright-completion-20261128)
git push origin HEAD:refs/heads/ci-only/browser-runtime/wsb-soak-20261128      # needs owner approval
# or, once the branch is on the remote:
gh workflow run browser-runtime-lifecycle.yml --ref ci-only/browser-runtime/wsb-soak-20261128 -f cycles=200
gh run watch "$(gh run list --workflow=browser-runtime-lifecycle.yml --limit 1 --json databaseId -q '.[0].databaseId')"
gh run download <run-id> -n browser-runtime-lifecycle-<run-id> -D out/
```

### 3b. A disposable Linux host with Docker (same steps as the workflow)

```bash
IMAGE=omnivyra-worker-lifecycle:local
LIMITS="--network none --memory=3g --memory-swap=3g --pids-limit=1024 --cpus=2"
node scripts/browser-runtime/lifecycle-soak.js --selftest
docker build --file Dockerfile.worker --tag "$IMAGE" .
mkdir -p out
HARNESS=(-v "$PWD/scripts/browser-runtime:/harness:ro" -v "$PWD/out:/out" -w /app)
MAIN="--cycles=200 --concurrency=3,8 --rounds=3 --contexts=30 --crashes=5 --shutdowns=3 --forcekills=3 --hardexits=2"
docker run --rm $LIMITS "${HARNESS[@]}" --entrypoint node "$IMAGE" /harness/lifecycle-soak.js --variant=no-init --out=/out/no-init.json $MAIN
docker run --rm $LIMITS "${HARNESS[@]}" "$IMAGE" node /harness/lifecycle-soak.js --variant=tini --out=/out/tini.json $MAIN
docker run --rm $LIMITS "${HARNESS[@]}" --init --entrypoint node "$IMAGE" /harness/lifecycle-soak.js --variant=docker-init --out=/out/docker-init.json $MAIN
docker run --rm $LIMITS --shm-size=16m "${HARNESS[@]}" "$IMAGE" node /harness/lifecycle-soak.js --variant=shm-small --out=/out/shm-small.json --scenarios=network,sequential --cycles=30 --heavy
docker run --rm $LIMITS --shm-size=16m "${HARNESS[@]}" "$IMAGE" node /harness/lifecycle-soak.js --variant=shm-small-noflag --out=/out/shm-small-noflag.json --scenarios=network,sequential --cycles=30 --heavy --drop-arg=--disable-dev-shm-usage
node scripts/browser-runtime/compare-variants.js out
```

To run only the new scenarios quickly (about 2 minutes):

```bash
docker run --rm $LIMITS "${HARNESS[@]}" "$IMAGE" node /harness/lifecycle-soak.js --variant=tini-b --out=/out/tini-b.json --scenarios=network,forcekill,hardexit,sequential --cycles=20
```

## 4. The synthetic Sales Navigator read (off-image)

`backend/tests/unit/salesNavPlaywrightSynthetic.test.ts` drives a run with the in-process driver
(`driveRunUnderLease`), under the run lease, with the Playwright reader. The pages are static fixtures served by
the test through `context.route` fulfil, with a dead proxy, a host-resolver rule that resolves nothing, and service
workers blocked. A red control proves an unfixtured request is aborted. The test then asserts that PI gets the
**same ingest call** as the extension route gets for the same pages.

The real-Chromium block runs only where Playwright's own Chromium is already installed. Otherwise it is skipped
and says so; the JSDOM block always runs.

On a Linux CI runner, which has no Docker requirement:

```bash
npx playwright install --with-deps chromium     # CI runner only, never on the owner's laptop
CI=true node node_modules/jest/bin/jest.js --runInBand --runTestsByPath backend/tests/unit/salesNavPlaywrightSynthetic.test.ts
```

Evidence from the local run on this laptop (Windows 10, Chromium 147.0.7727.15, revision 1217): 10/10 passed,
including the real-Chromium block. The log line was
`release {"page":"ok","context":"ok","browser":"closed"} in 24663 ms`.

**Finding:** on Windows, `browser.close()` takes about 21 to 25 s with or without the dead proxy (probe:
`C:/tmp/wsB-scratch/probe.js`, `probe2.js`). That is ten times the worker's 2 s `BROWSER_CLOSE_GRACE_MS`. Windows
is not the production platform, but the Linux number decides whether a normal shutdown closes browsers or
force-kills every one. Read `release_ms_*` in the `sequential` metrics.

## 5. Expected evidence (per variant JSON in `out/`, plus `out/ab-verdict.json`)

| Check | Required value (tini, docker-init) |
|---|---|
| `sequential: 200 cycles without failure` | ok |
| `*: no live chromium left` / `*: launcher registry empty` | ok, for every scenario |
| `*: zombie growth <= 0` | ok, for every scenario. `no-init` is the experiment (node as PID 1): its result is recorded, not gated |
| `crash: 5 kills detected as disconnects`, `crash: every next launch recovered` | ok |
| `shutdown: child exited 0 on SIGTERM`, `shutdown: no orphan chromium remains` | ok |
| `forcekill: 3 hung browsers released as force_killed` | ok. All 3 outcomes are `force_killed`; `failed` means the `/proc` marker lookup did not find the process |
| `forcekill: every release returned within its bound` | ok. Each `release_ms` is under 10000 (about 3 × 2 s bounds plus the kill) |
| `hardexit: child exited through the backstop` | ok. The child stdout shows `FORCE_KILLED n` with n ≥ 1, and the exit code is 0 |
| `hardexit: restart - a fresh child launches and shuts down cleanly` | ok |
| `sequential` metrics `release_ms_p95` / `release_over_2000ms` | **Recorded, not gated.** Record both numbers. A `release_over_2000ms` above 0 means the worker's shutdown force-kills browsers that a slower close would have closed; raise it with the owner of `workerShutdown.ts`. |
| `ab-verdict.json` | Every REQUIRED variant passes; the PID-1 and `/dev/shm` hypotheses are stated |

Record each result with the image digest and the commit sha it was built from, as "result @ sha".

## 6. Before the owner may consider enabling RPA login

The soak is necessary, not sufficient. The full list is in `SESSION-STORE-ACTIVATION.md`.
