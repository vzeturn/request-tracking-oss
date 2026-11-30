# ADR 0123: Owner is touched only for money, legal and irreversible customer data (RT-1048)

Status: accepted (partial: stage 4 of the 5-star coordination roadmap, H4 slice)

## Context
In week 48 the owner was touched 199 times (17 min each). ADR 0120 already let the hub answer option-bearing waits.
Remaining leaks: waits with no options, a 3-answers-per-3-hours cap that handed legitimate multi-decision work back
to the owner, and one message per decision.

## Decision
- Only three kinds (plus passwords/secrets, physical on-site steps and acceptance) keep an owner wait: new money,
  legal / acting in the owner's name, irreversible customer-data operations without a backup (`KEPT`, `PHYSICAL`, `ACCEPTANCE`).
- An AI owner wait with no options outside those kinds is decided by the hub at once (`waitOrDecide`, scheduled resume in 1 minute).
- The 3/3h cap is replaced by a content-based loop guard: the same question (fingerprint of its wording) answered twice in 24 h goes to the owner; other questions are never capped.
- One daily summary of hub decisions (`decisionDigest.ts`, cron job `decision_digest`) goes to the owner channel, silent, once per 24 h, only when there is something to say.

## Not in this slice
M4 (measure partner_check types and auto-verify them, scheduled partner reminders with a one-tap option) and the audit of remaining owner-parked flows (review failure after N rounds, acceptance, stale cron) need their own requests.
