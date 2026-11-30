# ADR 0036 — The hub AI's access requests are approved on their own unless destructive

Date: 2026-11-19 · Status: accepted

## Context

When the hub's AI (ops agent, acceptance check, weekly self-improvement) lacks a tool, key or access it files a
request ("Cấp cho trợ lý AI: …") for the project that manages it. Until now these were `origin 'ai_self'`: submitted,
normal priority and never auto-approved, so they waited on the owner and the AI stayed without the access it needed.
The owner (2026-11-19): requests for access that cannot damage the system are approved by the AI and done first.

## Decision

- A proposal that asks for something to be provided (`owner_provides` non-empty, or a gap raised by `raiseGap`) is
  filed with `origin 'ai_grant'` at priority **high** (urgent stays urgent). Other proposals stay `ai_self`.
- The pre-review never lowers an `ai_grant` priority and never asks the requester (the hub itself).
- `decideGrant` approves an `ai_grant` on the owner's behalf regardless of the project's approval policy, unless:
  the kill switch `TRIAGE_AUTO_APPROVE='0'` is on; the text holds a destructive word (`DESTRUCTIVE` in
  `autoApprove.ts`: delete/drop/reset/restore/revoke/rotate/deploy/release, money, invoices, passwords, private keys,
  secrets, superadmin/root/full access, user roles, and their Vietnamese forms); compliance is not `ok`; the
  recommendation is reject; or it duplicates another request. Held ones wait for the owner as before.
- The decision note says it was approved as an AI access request, so the owner can audit it.

## Consequences

- Read access, inspection tools and routine keys reach the AI the same day; anything that could destroy data, move
  money, release, or widen people's rights still needs the owner.
- The word list errs on holding: a false hold costs a tap from the owner, a false approval could cost data.
