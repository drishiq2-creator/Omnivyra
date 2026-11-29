# Sales Navigator: deployed vs enabled vs blocked (resolving "legal stop active" vs "live for Omnivyra")

Agent F, round 4, 2026-11-29. Repository and record evidence only: code read with `git show <ref>:<path>`, release
records in `C:/omnivyra-archive`, memory notes (read-only), migrations, switch **names** (no `.env*` value read).
`GL` = `C:/omnivyra-archive/programme-20261103/completion-20261108/final-20261108/salesnav-golive/`.
`MEM` = `C:/Users/lenovo/.claude/projects/c--virality/memory/`.

## 1. Answer

**Both statements describe different layers; only one of them is about extraction.**
- "Sales Navigator is live for Omnivyra" is true of the **deployment and tenant layers**: the code, the routes and the
  three tables are in Production, and the Omnivyra company's two tenant flags are ON (2026-11-21).
- "The legal stop remains active" is true of the **platform switch**: `SALESNAV_EXTENSION_LEGAL_CLEARED` was set
  `false` on Vercel Production at 2026-11-26T06:53:19Z, and the gate checks it first. With it not exactly `'true'`
  no run can be created and any running run is closed on its next `/next`.
- So: **deployed yes, tenant-enabled yes, extraction blocked.** "Live for Omnivyra" in the 11-22 notes was written
  while the switch was `true` and is superseded (GL `round28/CT-ROUND28-SALESNAV-CONTINUATION-CHECKPOINT.md` section
  1.5, "Stale-doc note"). Agent F's own `contracts/MIGRATION-GRAPH.md` lines saying "Sales Navigator is ON for the
  Omnivyra company" mean the tenant flags and the live **table**, which is the reason 020/060/080 must treat
  `salesnav_extraction_runs` as live; they do not mean extraction is permitted.

## 2. Deployed (code on `main`)

Production web = `main` 4a957d29e (`dpl_E55G`, R28); worker = `d9d047ae8`. `git diff 4a957d29e d9d047ae8` touches no
Sales Navigator file, so the lines below are the same at both.

| Capability | Where (`d9d047ae8`) |
|---|---|
| Gate: legal switch -> tenant flags -> acknowledgement, fail closed | `backend/services/salesNav/gate.ts:26-46`; switch name built at `:18` (`SALESNAV_${T}_LEGAL_CLEARED`), strict `!== 'true'` at `:30` |
| Extension routes `/bind`, `/runs/open`, `/status`, `/next`, `/pages`, `/pause`, `/close`, `/cancel` | `backend/apiHandlers/salesNav/extensionRoutes.ts:83,99,118,145,173,194,201,210` |
| UI routes `/setup`, `/ack`, `POST /runs` | `backend/apiHandlers/salesNav/uiRoutes.ts:59,88,116` (resume `:157`, cancel `:187`) |
| Run loop | `backend/services/salesNav/loop.ts` (`/next` gate at `:83-86`) |
| Tables + quota + consent capability | migrations 073/074/075, APPLIED 2026-11-21 (`.../apply-salesnav3-20261121/APPLY-SALESNAV3-RECORD-2026-11-21T16-33-26-126Z.json`, postconditions pass; file bytes identical at `f54ff2987`, `main`, candidate) |
| UI page `/prospects/salesnav` | exists only when built with `NEXT_PUBLIC_SALESNAV_UI_ENABLED=true` (`pages/prospects/salesnav.tsx:15`) |
| Extension | Sales Navigator package 1.0.0 has **no** Web Store listing (`production_extension_id: null`); internal unpacked only |
| Worker | no Sales Navigator code path on `d9d047ae8` (the worker dispatcher exists only on the candidate, behind `SALESNAV_WORKER_DISPATCH_ENABLED`, default off) |

## 3. Enabled (switches and flags, as recorded)

| Switch / flag | Recorded value | Evidence |
|---|---|---|
| `SALESNAV_EXTENSION_LEGAL_CLEARED` (Vercel Production) | `true` from 2026-11-21, **`false` since 2026-11-26T06:53:19Z** (the only variable changed; Sensitive, not readable back) | MEM `project_salesnav_readiness_audit_20261125.md` "Flag correction"; GL `round28/...CHECKPOINT.md` 1.5; GL `round30/CT-ROUND30B-OPEN-ACTIVATION-GATES.md:18` (G-8 "`false` (recorded); not changed"); GL `round28/CT-ROUND28-FINAL-RELEASE-REPORT.md:58` ("Production = `false`") |
| Deployment carrying it | `dpl_5nmF` (built 06:53:41Z, after the change) and `dpl_E55G` (11-27, later still); Vercel environment changes apply to deployments created after them | same records |
| `SALESNAV_RPA_LEGAL_CLEARED`, `SALESNAV_API_LEGAL_CLEARED` | never recorded as set; unset = closed (strict comparison) | `gate.ts:30` |
| Tenant flags `salesnav_extraction`, `salesnav_transport_extension` for the Omnivyra company | **ON** since 2026-11-21 17:46Z; on no other company (`salesnav_flags_elsewhere: []`); no later record turns them off | `.../apply-salesnav3-20261121/SALESNAV-FLAGS-RECORD-on-2026-11-21T17-46-49-513Z.json`; CHECKPOINT 1.5 last paragraph |
| Restriction acknowledgement | text is `placeholder-v0` (wording status placeholder, pending counsel) | `backend/services/salesNav/restrictionAck.ts:10-30` @ `d9d047ae8` |
| Signed-in confirmation of `/api/salesnav/setup` showing `legal_not_cleared` | **not recorded** (owner check pending since 11-26) | CHECKPOINT 1.5 "Still open" |

## 4. Blocked (what the legal switch does on `main` today)

Yes: on `main`, `SALESNAV_EXTENSION_LEGAL_CLEARED === 'true'` is **required** for every gated route, and the
recorded value is `false`. With PR #471 unmerged, what gates Sales Navigator on `main` is exactly `gate.ts:30`:

| Route (`d9d047ae8`) | Under the legal stop |
|---|---|
| `POST /api/salesnav/status` (`extensionRoutes.ts:118-121`) | 200 with `enabled: false, gateReason: 'legal_not_cleared'` |
| `GET /api/salesnav/setup` (`uiRoutes.ts:59-70`) | 200 with `gate: {allowed: false, reason: 'legal_not_cleared'}` |
| `POST /api/salesnav/runs` (`uiRoutes.ts:125-127`) | 403 `GATE_CLOSED` / `legal_not_cleared`; nothing parsed, **no run can be created** |
| `/runs/:id/next` (`loop.ts:83-86`) | a running run is **closed** `refused/gate_closed`; no page is reserved |
| `/pages` (`extensionRoutes.ts:173-186`), `/bind` (`:83-97`), `/ack` (`uiRoutes.ts:88`) | **NOT gated on `main`** (round 11 decision pack row 3/K18). `/pages` needs a page reserved by `/next`, which the gate refuses, so no lead can be ingested; `/bind` and `/ack` still write a binding / an acknowledgement |
| `/pause`, `/close`, `/cancel`, `/runs/open` | allowed (stop paths) |

What PR #471 / round 30 adds (it is unmerged on `main`, and **included in the candidate** as `530a6c230`): the legal
switch alone (`salesNavLegalCleared`, candidate `gate.ts:25-39`) also stops `/bind`, `/pages` and `/ack` with the
fixed body `SALESNAV_LEGAL_STOP_BODY` (candidate `extensionRoutes.ts:234-236` for the stopped routes and `:108-111` for the heartbeat write, `uiRoutes.ts:121`), and the
Control Tower entry (`controlTowerRoutes.ts:66,109`) stops when no engine is legally cleared.

On the candidate there is a **second, independent closure**: the Control Plane treats TPIG mode `off` (the default)
as closed (`automationControlPlane/governanceTpig.ts` header rule 2; `evaluateExecutionGovernance` at /next, /pages,
lease claim/renew, resume). Even with the legal switch `'true'`, the candidate opens no Sales Navigator engine until
TPIG is `observe`/`enforce`, its three migrations are applied, and an agreement is accepted.

## 5. Consequences for this release

- "Sales Navigator live for Omnivyra breaks if 020 is missing" (RELEASE-COMPATIBILITY-MATRIX 2.1) means: the run
  **reads** (status, open run, cancel, UI history) fail; extraction itself is already stopped by the legal switch.
- The candidate tightens the stop (#471 guards + TPIG closure). No step in this programme changes
  `SALESNAV_EXTENSION_LEGAL_CLEARED`, the tenant flags or the acknowledgement text.
- Owner checks still open: the signed-in `/api/salesnav/setup` read (do not click Accept); whether any run was
  created between 2026-11-21 16:33Z and 2026-11-26 06:53Z while the switch was `true` (D4 Q10 counts by status and
  day).
