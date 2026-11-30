# ADR 0120: The AI decides within its authority; owner waits are for what only the owner can do

- Status: accepted (2026-11-24, RT-0937). Supersedes the "general decisions stay with the owner" part of ADR 0109 (RT-0793).

## Context

On prod over three days, 430 owner waits came from cloud sessions and 54 from the iMac. Almost all of them were
within the AI's standing authority (owner rule RT-0416): a review that failed at the gate's last round, a missing key
or permission, a technical or design choice, and a hub job that asked "AI fixes it?". `waitOrDecide` already let the
hub answer access questions and rich-option asks (ADR 0115), but plain-option questions and hub job calls still
reached the owner. `releaseOwnerWaits` only ran in owner mode and answered nothing but access.

## Decision

- One authority test (`tierOf` + `ownerOnly` in ownerWaits.ts) keeps a wait with the owner only when it touches new
  money, law or contracts, customer-data deletion without a backup, passwords or secrets (KEPT), a step a person must
  do on site or on their own device (PHYSICAL), or acceptance of the work (ACCEPTANCE; also DONE_CLAIM, RT-0793).
- `set_waiting owner` from an AI session with options goes through the decision ask: within authority the hub picks
  the recommended option (first by convention) at once and the session continues. A missing key is refused with the
  route (request_capability). After 3 hub answers on one request in 3 hours the next ask reaches the owner.
- Hub job calls (hubCalls.ts) use the same test: within authority the request is handed to the AI, no owner call.
- `releaseOwnerWaits` answers backlog owner waits with the same test, owner mode or not; open decision cards and
  step-up taps are left alone.
- A failed review parks on the owner only after `review_rounds_before_owner` failed rounds (default 3, never fewer
  than the gate's rounds).
- Switches in `dispatch_tuning`: `owner_wait_auto_answer` (default true), `review_rounds_before_owner`.

## Consequences

- The owner is asked about money, law, data deletion, passwords, physical steps and acceptance only.
- A wrong hub choice is visible in the decision card log and the request history; the owner can still answer the
  request differently, and switching `owner_wait_auto_answer` off restores the old behaviour without a deploy.
