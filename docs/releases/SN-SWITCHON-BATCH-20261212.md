# Sales Navigator switch-on batch, 2026-12-12: release notes

Covers these commits: §3 G F1-F6 (1138f279b), P2-B3 (614c8a444, 7b5e7e4f1, merge 5d3fd2e82), and the Company Admin walk fixes plus the G follow-ups on top of 5d3fd2e82.

TPIG_ACCEPTANCE_ENABLED stays OFF and the pricing hold stands. No migration, flag or deploy is part of this batch.

## What a Company Admin will see after deploy

### Every existing Company Admin seat attestation shows "Lapsed" (G A-2, expected)

- **Change.** The §3 attestation wording version is now derived from the approved agreement's seat-attestation text: `sn-att.<12 hex>`, the sha256 of `seat_attestation\n` + heading + body. Before this batch, main stored a constant version.
- **Effect.** Every attestation already recorded in production carries the old constant. After deploy, each one shows **"Lapsed: the attestation wording changed - renew it"** in Team seats. Its allowance reads 0 and it is left out of the company's eligible total.
- **This is correct.** An attestation counts only under the wording it was made with.
- **What Company Admins need to do.** Renew each seat once in Team seats.
- **Unaffected.** Omnivyra Super Admin seat evidence carries no wording version.
- **Before telling customers:** count the affected rows (mechanism `company_admin_seat_attestation`, not revoked) with a read-only query through CT.

### Who attests a seat

- Onboarding and request-form text used to say "ask your Omnivyra Super Admin to record your seat". It now says **"Ask your Company Admin to attest your Sales Navigator seat (Team seats)"**, and those steps are attributed to the Company Admin.
- Entitlement is still set by Omnivyra, and its copy is unchanged.

### No LinkedIn member id on Company Admin pages (walk gap 4)

- **Pages affected:** Team seats, Account access (invitations and usage grants) and Allocation.
- **What they show.** Each account appears as "LinkedIn account ending NNNN" and is addressed by an opaque per-company key. This is the allocation route's existing scheme.
- **API contract changes** (Company Admin routes only):
  - `/api/salesnav/seat-attestation`:
    - GET `members[]` returns `accountKey` and `label` instead of `memberId`;
    - POST takes `accountKey`. A raw `memberId`, or no / a malformed key, is 400 `ACCOUNT_KEY_REQUIRED` (this replaces 400 `INVALID_MEMBER`). A key that is not one of this company's accounts is 404 `NOT_OWNED`. If the company's accounts cannot be read, the answer is 503 `UNREADABLE`.
  - `/api/salesnav/admin/invitations` GET:
    - `redeemed_account: { accountKey, label } | null` replaces `redeemed_member_id`;
    - `limits: { defaultHours, maxHours }` is added.
  - `/api/salesnav/admin/grants`:
    - GET returns `grants[].accountKey` and `label` instead of `member_id`, and `accounts` as `[{ accountKey, label }]`;
    - POST takes `accountKey`. A raw `memberId`, or no / a malformed key, is 400 `ACCOUNT_KEY_REQUIRED` (this replaces 400 `MEMBER_ID_INVALID`). A key that is not one of this company's accounts is 404 `MEMBER_NOT_OWNED`. If the company's accounts cannot be read, or the list is truncated, the answer is 503 `STORE_UNREADABLE`. The agreement check comes before all of these (see grant parity below).
  - `/api/salesnav/admin/grants/revoke` takes `{ grantId }` only:
    - the account comes from the grant row, in this company;
    - an unknown grant, or another company's, returns 404 `GRANT_NOT_FOUND`;
    - a raw `memberId` in the body is 400 `ACCOUNT_KEY_REQUIRED`;
    - if the grant cannot be read, the answer is 503 `STORE_UNREADABLE`.
  - Keys are built from the canonical member id, so a stored `urn:li:fsd_profile:<id>` and `<id>` would be the same account. The grant create and grant revoke RPCs receive the id exactly as stored. The seat and allocation POSTs re-canonicalise it, as before. In practice stored ids are already canonical: the `^ACoAA` CHECK on the owner table enforces it, so the non-canonical case cannot occur under the schema and this is defence in depth.
  - Allocation POST checks both `dailyAllocation` and `suspended` before any write.
- **Unchanged:** the Super Admin seat-evidence surface keeps member ids.

### A usage grant needs the accepted agreement (grant parity)

- Creating a usage grant now refuses, before any write, unless the company has accepted the current Sales Navigator agreement.
- It uses the same codes as invitations: 409 `AGREEMENT_REQUIRED`, 409 `AGREEMENT_UNAVAILABLE`, 503 `AGREEMENT_UNREADABLE`.
- Revoking a grant is never gated.

### Other visible fixes

- **Agreement accept / withdraw / request.** "We could not verify your membership" and "We couldn't check your company's current acceptance" now show. Previously both read as "couldn't confirm".
- **A Super Admin on a company's settings page** sees who attests seats instead of "The team seats could not be read".
- **Server values shown.** The attestation term, the invitation lifetime and the allocation input maximum (the policy max capped by the entitlement) now come from the server.
- **Allocation errors.** On the accounts panel (the one the settings page mounts), every allocation error has its own words, and a definite refusal never reads as "could not be confirmed". The unused `SalesNavAllocationPanel` default export (PL-277) keeps its old error text.
- **Team seats wording.** A seat attested under an earlier acceptance now says "renew it" once the company has accepted again, instead of "accept the agreement" (G A-1).

## Known and accepted

- **G A-3: the Team seats GET is slow for large teams.**
  - It asks the TPIG decision once per attested seat, one after another (N sequential reads).
  - That is fine at today's team sizes. If Team seats load times grow with team size, read the decision once and reuse it.
- **PL-279: the Chrome extension's bind messages** lack text for `AGREEMENT_REQUIRED`, `AGREEMENT_UNAVAILABLE`, `AGREEMENT_UNREADABLE` and `BIND_AGREEMENT_REQUIRED`. They arrive with the next extension RC; until then the extension shows its generic bind error.
- **PL-281: one Company Admin surface still shows member ids.** UnboundMembersPanel ("release an unbound account") and `POST /api/salesnav/members/release` still show and take the LinkedIn member id. The fix is the same key + label scheme. It is a write path, and this batch does not change it.
- **PL-284: the account key is an unkeyed hash.** Someone who already knows a LinkedIn member id and the company id could confirm a key. Moving to an HMAC would change every key, including the allocation route's, so it is registered for later.
- **PL-276 / PL-277:** the Company Admin checklist steps (design) and removing the unused allocation panel export are registered, not in this batch.
