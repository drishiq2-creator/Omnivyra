# Sales Navigator server-browser sign-in: threat model (C6 option A1)

Status: built locally, default OFF, not deployed. Date: 2026-12-07.

The user signs in to LinkedIn once, themselves, inside a Chromium that the Omnivyra worker runs. The browser's screen reaches the user as a JPEG screencast over a WebSocket, and the user's mouse and keyboard input comes back over the same socket. Cookies and sessions are never handed over by the client: `rpa/auth/start`, `save-session` and `complete` stay 410.

Code:
- worker endpoint: `backend/workers/remoteLoginGateway.ts`, wired by `backend/workers/remoteLoginWiring.ts` and mounted from `backend/workers/main.ts`;
- sign-in browser: `backend/services/browserSecurity/remoteLoginSession.ts`;
- token: `backend/services/rpaWorker/rpaAuthTokens.ts` (`issueRemoteLoginToken`, `verifyRemoteLoginToken`, `consumeRemoteLoginToken`);
- web mint route: `pages/api/salesnav/remote-login/token.ts`, handled by `backend/apiHandlers/salesNav/remoteLoginToken.ts`.

## Assets and threats

| Asset | Threat |
|---|---|
| The user's LinkedIn password and 2FA code (typed into the remote browser) | logged, captured or replayed by anyone other than the user |
| The resulting LinkedIn session (cookies) | exfiltrated, or used for another tenant or purpose |
| The worker's browser (a public endpoint drives a real browser) | unauthenticated control; driving it to arbitrary sites (SSRF, open proxy); resource exhaustion |

## Controls and tests

Test files: `G` = `backend/tests/unit/remoteLoginGatewayC6.test.ts`, `R` = `backend/tests/unit/remoteLoginTokenRouteC6.test.ts`, `S` = `backend/tests/unit/remoteLoginSessionC5.test.ts`, `N` = `backend/tests/unit/browserSecurityLoginPurposeC4.test.ts`.

| # | Control | Where | Test (with control) |
|---|---|---|---|
| T1 | **Single-use, short-TTL token**: HMAC, 60 s, bound to company, user, login-session id, purpose `salesnav_read` and platform `linkedin`. Verified on the worker before any frame or input; a consumed nonce is refused. | `rpaAuthTokens.ts` | G: "verifies with every binding field", "expired", "tampered", "replay"; endpoint: "replayed token -> 401", "expired token -> 401" |
| T2 | **Domain separation** from the 410 hand-over tokens: neither kind verifies as the other. | `rpaAuthTokens.ts` | G: "domain separation" |
| T3 | **Missing or bad token** is refused at the HTTP upgrade (401). The token travels only in `Sec-WebSocket-Protocol`, never in the URL, so it never reaches access logs. | `remoteLoginGateway.ts` `onUpgrade`, `tokenFromProtocols` | G: "missing token -> 401; bad token -> 401; CONTROL ... 101" and "the token rides in Sec-WebSocket-Protocol only" |
| T4 | **Cross-tenant**: a token for another company or user that names an open login-session id gets 403. The browser always starts for exactly the token's company and user; the client never supplies either. | gateway | G: "cross-tenant ... -> 403" |
| T5 | **Strict Origin allow-list**: exact https origins from `SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS`. Missing, other or none configured gets 403. | gateway `allowedOrigins` | G: "Origin not on the allow-list / missing / none configured -> 403" |
| T6 | **No unauthenticated upgrade path**: every check runs before `handleUpgrade`. With the switch off, `main.ts` registers no `upgrade` listener, so Node closes every upgrade. When the switch is on, any other path gets 404. | gateway, `remoteLoginWiring.ts`, `main.ts` | G: "switch ... -> 404", "another path -> 404"; R: "switch off -> nothing mounted; CONTROL on -> one listener" |
| T7 | **Default-OFF switch**: the worker mounts only when `SALESNAV_REMOTE_LOGIN_WS_ENABLED` is exactly `true` on the browser worker. The web route answers 404 unless `SALESNAV_REMOTE_LOGIN_ENABLED` is exactly `true`. | gateway `remoteLoginWsEnabled`, token route | G: switch cases; R: "web switch ... -> 404" |
| T8 | **Mint gate**: tenant membership with no platform-admin bypass, a role in `REMOTE_LOGIN_ROLES` (Company Admin only, owner 2026-12-07), the RPA route gate (legal switch, flags, FINAL notice, acknowledgement) and a `wss://` endpoint. | token route | R: role, gate and endpoint cases, each against the CONTROL |
| T9 | **Input whitelist only**: mouse and wheel within the viewport; named keys only (Enter, Tab, Backspace, Delete, Escape, arrows, Home, End, Shift); Shift is the only modifier; printable `insertText` up to 256 characters. There is no navigation, URL, eval, script or CDP passthrough, and unknown fields are refused. | `remoteLoginSession.ts` `validateLoginInput`, `cdpCallFor` | S: whitelist table plus "a refused message never reaches the browser"; G: "input goes through the session whitelist" |
| T10 | **Navigation confinement**: purpose `linkedin_login`. Main-frame navigation is limited to LinkedIn sign-in, checkpoint and 2FA pages, `/feed/` and `/sales/home`. Sub-resources are limited to LinkedIn, `*.licdn.com` and the challenge hosts (UNVERIFIED). This is enforced by both the route guard and the egress CONNECT proxy, which also refuses private IPs. | `navigationPolicy.ts`, `secureBrowserContext.ts`, `egressProxy.ts` | N (all) |
| T11 | **Per-connection rate**: at most 60 messages per second; excess messages are dropped, never dispatched. Three consecutive seconds over the limit closes the socket (1008). Maximum message size is 2 KB (`ws` `maxPayload`). | gateway | G: "per-connection rate" |
| T12 | **Per-IP limits**: at most 10 upgrade attempts per minute and 2 open connections per IP (429). The client IP comes from the socket, or from the last `X-Forwarded-For` hop only when `SALESNAV_REMOTE_LOGIN_TRUST_PROXY=true` (Railway's header is UNVERIFIED). | gateway `clientAddress` | G: "per-IP upgrade rate" |
| T13 | **Idle and absolute TTL**: 3 min idle and 10 min absolute. Either one closes the browser and saves nothing. | `remoteLoginSession.ts` | S: "idle", "TTL" |
| T14 | **One viewer per session and one session per (company, user)**: a second connection gets 409, a second start is refused, and there is a process cap. | gateway, session registry | G: "one viewer ... -> 409"; S: "ONE session per user" |
| T15 | **Closed on revoke**: `revoke(org, user)` closes the session with code 4001. While open, every 15 s the worker re-checks the gate AND whether the web disconnect route recorded `salesnav_login.revoke_requested` for this company and user since the token was minted (`remoteLoginWiring.stillAllowedFor`, cross-process through `audit_events`); either closes the WebSocket and the browser. A requested revoke also refuses the save step. A closed socket closes the browser. | gateway, `remoteLoginWiring.ts` | G: "revoke closes the session", "the socket closing closes the browser session"; `remoteLoginDisconnect.test.ts`: "the web disconnect -> the worker's next re-check closes the WebSocket", "a revoke requested before the save step refuses the save" |
| T19 | **Disconnect deletes the stored session** (the notice's promise): `POST /api/salesnav/remote-login/disconnect`, by the session's owner or a Company Admin, tenant-scoped, only a `salesnav_read` envelope. The ciphertext is replaced by a marker (revoked, `revoked_at`), proven by read-back and audited (`salesnav_login.revoked`). A drive of that member stops at its next page (`salesNavReaderSessionPort` re-checks the row before every page). | `remoteLoginDisconnect.ts`, `salesNavReaderSessionPort.ts` | `remoteLoginDisconnect.test.ts` (owner ok, non-admin refused, cross-tenant refused, not restorable, engagement session untouched); `salesNavReaderSessionRevokedMidDrive.test.ts` |
| T16 | **Frames, keys and text are never logged.** Log lines carry codes only. Frames are relayed, never stored. | gateway, session | G: "frames/keys never logged"; S: "SUCCESS ..." (password, cookie and frame absent from logs and audit) |
| T17 | **Only a verified identity is saved**: success requires one member named by the server bytes on `/sales/home`; the DOM can only refuse. The session is sealed with purpose `salesnav_read` (C1), so it cannot drive LinkedIn like, reply or DM actions. | session, `rpaSessionStore.ts` | S: "identity UNREADABLE -> nothing saved"; `rpaTenantSessionStore.test.ts` C1 cases |
| T20 | **Role re-read (G-SEC F3)**: every 15 s re-check and the save step re-read active membership + COMPANY_ADMIN (`isActiveCompanyAdmin`, no platform bypass); a read error counts as not allowed. | `remoteLoginWiring.ts` | `remoteLoginDisconnect.test.ts` "F3: ..."; `remoteLoginSecurityPins.test.ts` P3; `remoteLoginGuardPins.test.ts` N1b |
| T21 | **Save window (G-SEC F4)**: `ended` is checked right before the save; after the save the revoke signal is re-read and the binding recorded, and either failure revokes the sealed row at once and finishes `revoked` / `binding_refused`. | session, wiring | `remoteLoginDisconnect.test.ts` "F4: ..."; `remoteLoginSecurityPins.test.ts` P4 |
| T22 | **Handshake and transport hygiene (G-SEC F1/F2/F9)**: a refused handshake releases the session and IP slots; frames are dropped while more than 4 MB is queued; only LinkedIn cookies and origins are sealed; token expiry is judged on the worker clock with 5 s skew; the per-IP history is pruned; no mount when `DEBUG` enables Playwright protocol logging (G-SEC S1: Playwright 1.59.1's bundled debug algorithm reproduced exactly - unescaped patterns, `-` exclusions - inside a try/catch that refuses on a compile error, plus any regex metacharacter refuses; compared against the real bundle in `remoteLoginDebugGuard.test.ts`); challenge frames only on `/fc/` and `/v2/` (UNVERIFIED). | gateway, session, tokens, wiring, navigationPolicy | `remoteLoginSecurityPins.test.ts` P1/P2; `remoteLoginGatewayC6.test.ts`; `remoteLoginTokenRouteC6.test.ts`; `browserSecurityLoginPurposeC4.test.ts`; `remoteLoginDisconnect.test.ts` (cookie filter) |
| T23 | **One live sign-in per member (G-FLOW N-9)**, and a member owned by another company is refused before the save (N-3). | session registry, `memberBinding.checkServerLoginMember` | `remoteLoginDisconnect.test.ts` "N-9", "N-3" |
| T24 | **Disconnect ordering and proof (G-SEC B1, N2, N4)**: `/disconnect` inserts the live-revoke signal BEFORE reading any stored session; an after-save undo whose wipe is not proven finishes `revoke_not_proven` (UI + audit say the session may still exist); the admin re-read is bounded to 5 s (a timeout closes). | `remoteLoginDisconnect.ts`, wiring, session, panel | `remoteLoginSecurityDeltaPins.test.ts` D2/D3; `remoteLoginGuardPins.test.ts` N2/N4; panel N2 test |
| T18 | **Binding agreement (C7)**: the member must match the user's existing extension or server-login binding; otherwise nothing is saved. | session `beforeSave` hook | C7 tests |

## Residual risks and UNVERIFIED items

- The challenge-host list (`LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED`) and whether the installed headless shell supports `Page.startScreencast` are both unverified. Confirm them in the owner-run first sign-in.
- The single-use nonce store lives in the worker process. That is correct only while the worker runs one replica (`railway.json` `numReplicas: 1`).
- `ws` is a transitive dependency (lockfile 8.22.0) and is not declared in `package.json`. Declaring it requires an owner-approved `npm install` to update the lockfile.
- The sign-in happens from the worker's egress IP. A static egress IP is an infrastructure decision.

## Production configuration this needs (none applied)

- **Railway (worker service):**
  - a public domain for the service (the existing HTTP port 8080, path `/salesnav/remote-login`);
  - `SALESNAV_REMOTE_LOGIN_WS_ENABLED=true`;
  - `SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS=<the exact app origin, e.g. https://app.omnivyra.com>`;
  - optionally `SALESNAV_REMOTE_LOGIN_TRUST_PROXY=true`, after verifying Railway's `X-Forwarded-For` behaviour;
  - `RPA_AUTH_SECRET` (or `AUTH_SECRET`), identical to the web value;
  - `SALESNAV_RPA_LEGAL_CLEARED=true`, once legal clears it.
- **Vercel (web):**
  - `SALESNAV_REMOTE_LOGIN_ENABLED=true`;
  - `SALESNAV_REMOTE_LOGIN_WS_URL=wss://<railway public domain>/salesnav/remote-login`;
  - the same `RPA_AUTH_SECRET` / `AUTH_SECRET`;
  - `SALESNAV_RPA_LEGAL_CLEARED=true`.
