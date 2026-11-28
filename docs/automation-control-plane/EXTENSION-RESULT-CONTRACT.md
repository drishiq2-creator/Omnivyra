# Extension result contract — uncertain outcomes (wire contract W1)

Decided by Control Tower in review 3 (R3-1). Server: `pages/api/extension/action-result.ts`,
classifier `backend/services/communityAiPersistedStatus.ts` (`EXTENSION_UNCERTAIN_ERROR_CODES`,
`isUncertainExtensionReport`).

## W1. `POST /api/extension/action-result` — a result whose outcome is uncertain

A command result whose platform side effect **may or may not have happened** (the click was made and the page
then timed out, the handler threw after it started typing/sending, the lease was lost while the send was in
progress) must never be stored as `failed`: `failed` means "provably not sent" and is re-sendable.

The client marks such a result with

```json
{ "commandId": "...", "leaseId": "...", "status": "failed",
  "result": { "success": false, "outcome_unknown": true, "error_code": "TIMEOUT", "error_message": "..." } }
```

The server treats a `status: 'failed'` report as **uncertain** when EITHER

- `result.outcome_unknown === true` (literally `true`; any other value is ignored), OR
- `result.error_code` is one of these exact codes (accepted without the flag, so already-released builds are
  covered; compared case-insensitively after trimming):

| error_code | meaning |
|---|---|
| `LEASE_LOST_OUTCOME_UNKNOWN` | the lease was lost while the send was in progress |
| `TIMEOUT` | the handler timed out after it started acting on the page |
| `HANDLER_EXCEPTION` | the handler threw after it started acting on the page |
| `POST_SUBMIT_EVIDENCE_MISSING` | (review 3 R3-1b, released builds) clicked; the post-submit evidence is missing |
| `SUBMIT_NO_ANSWER` | (R3-1b) the tab gave no answer to `submit_write` |
| `TAB_TIMEOUT` | (R3-1b) the message to the tab timed out |
| `NO_RESPONSE` | (R3-1b) the tab answered nothing |
| `TAB_UNREACHABLE` | (R3-1b) the message to the tab was rejected. Released builds also send it when the tab closed BEFORE the message was delivered; the code alone cannot tell the two apart, so it is treated as uncertain (fail safe: an operator resolves it) |
| `CONTENT_SCRIPT_ERROR` | (R3-1b) the content script threw while handling the operation |
| `ALREADY_SUBMITTED` | (R3-1b) the tab had already acted on this command |
| `NO_RESULT` | (review 4 F-6, released builds) the handler RAN and returned nothing: a write may have clicked. New builds also send `outcome_unknown: true` with it for a write action |

Pre-click refusals (`COMPOSER_NOT_FOUND`, `TARGET_NOT_ACTIONABLE`, `SUBMIT_NOT_AVAILABLE`, …) are definite: they stay
`failed`. Review 4 F-5: so is `TAB_NOT_DELIVERED` (`EXTENSION_DEFINITE_NOT_DELIVERED_CODE`). New builds send it with
`clicked: false` when the submit message provably never reached the tab (no receiving end / no tab). Released builds
send `TAB_UNREACHABLE` in that case, and `TAB_UNREACHABLE` stays uncertain. A new build should send `outcome_unknown: true` explicitly and may then use any code.

No server code reads `submit_attempted_at` (the extension's comments mention it; the server neither stores nor
consults it): uncertainty is decided ONLY by `outcome_unknown` and the codes above.

An uncertain report is persisted as `status = 'skipped'`, `skip_reason = 'OUTCOME_UNKNOWN'` (the existing
lost-response vocabulary; no new status) with `execution_result.response.outcome_unknown = true`, and the lease
fields are cleared. The answer is `{ success: true, status: 'skipped', outcome_unknown: true,
skip_reason: 'OUTCOME_UNKNOWN' }`. `classifyPersistedCertainty` reads the row as `outcome_unknown`: nothing
re-sends it automatically (the bulk prior-send guard refuses the target, the RPA retry gate refuses it); an
operator resolves it after checking the platform (`/api/super-admin/community-ai/resolve-outcome`). Review 4
F-1: an operator "not on the platform" (`not_sent` / `skipped`) on such a row (its outcome came from the extension:
`execution_result.source = 'extension'`) is refused `too_early` until 24 h after the row's `updated_at`, exactly as
for an expired extension claim (`EXTENSION_NOT_SENT_MIN_EXPIRED_MS`): the extension handler that timed out may
still act in its tab. The write re-checks it (CAS on `updated_at`). `executed` is not held.

A failure is `failed` **only** when it carries none of the codes above and no `outcome_unknown: true`. A client
that knows nothing reached the platform (target not found, a gate refused before any action) must send a
specific code (e.g. `TARGET_NOT_FOUND`) and must not set the flag.

`status: 'success'` is unchanged: `confirmed: true` = `executed`, otherwise `sent_unverified`
(stored `skipped` / `SENT_UNVERIFIED`).

Rows an older server stored as `failed` with `execution_result.source = 'extension'` and one of the codes above
(or `response.outcome_unknown = true`) are classified `outcome_unknown` as well.

## Late results after an operator resolution

A result for a row an operator already resolved (on this reporter's exact lease) is appended to
`execution_result.late_extension_results` with `outcome_unknown` set as above; the status never changes. An
uncertain late report contradicts an operator's `not_sent` / `skipped` resolution (`conflicts_with_resolution:
true`; the row classifies `outcome_unknown`, never re-sent, an operator may re-resolve it). The append is a CAS on
the row's `updated_at`; a miss re-reads and retries once, so concurrent late reports cannot overwrite each other.

## Released-build residual risk (review 4, recorded, not fixed server-side)

The RELEASED extension line (`src/feat/split-packages-20261122`: `core/commandProcessor.js`
`processCommandWithRetry`, `shared/resultContract.js` `isTransient`) treats `TIMEOUT` as transient for EVERY action,
writes included, and retries up to `MAX_RETRIES` (3). `Promise.race` does not cancel the timed-out handler, so a
write that timed out after it clicked can be executed again by the retry: a possible double post. This happens
inside the extension, before the result is sent. The server cannot prevent it. The server only stores the final
`TIMEOUT` as uncertain (skipped / `OUTCOME_UNKNOWN`), so nothing re-sends it again on top.

The new build (review 3 E-1) treats `TIMEOUT` / `HANDLER_EXCEPTION` / `LEASE_LOST_OUTCOME_UNKNOWN` as terminal for a
write (never retried) and sends `outcome_unknown: true`. **Mitigation: roll out the new extension build.** Until
every installed extension runs it, a released build can still retry a timed-out write.
