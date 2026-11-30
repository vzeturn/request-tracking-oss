# ADR 0060: The hub checks its own health every 30 minutes

Date: 2026-11-20 · Status: accepted · Request: RT-0357

## Context
Owner answers sat for up to two hours: an answer turns a wait into a due schedule, but the cloud session that parked the
request still held its two-hour claim, so the dispatcher skipped it (RT-0346, 0326, 0335, 0352). Nothing in the hub
noticed. The owner asked that the hub check itself every 30 minutes on a cheap model and call a stronger model when
something is wrong.

## Decision
- Dispatcher fix: a request the cloud holds, now due, whose pass has not been used since it became due, is taken at
  once; its old claim and pass no longer count.
- `health_check` cron job, once per 30-minute slot (`health_slot` setting). Deterministic probes over approved and
  in-progress requests plus the cron loop's recorded job failures (`job_failures`, last 30):
  answer not taken (high), hub wait whose blocker is done (high), hub wait with no blocker and no open need (medium),
  cloud session silent > 60 min behind the dispatcher's lease (medium), orphaned in-progress (medium), approved idle
  > 3 h (low), a job failing in the last 35 min (high from two failures).
- Safe fixes are applied on the spot and logged as `health_fix` events: a hub wait becomes a due schedule; a silent
  cloud session's lease and claim end now; a cloud claim blocking an answer is released. A machine's claim is never
  touched.
- Haiku (`HEALTH_MODEL`) reads the snapshot and findings every run (usage kind `health`, inside the hub budget).
  Escalation to Sonnet (`HEALTH_ESCALATE_MODEL`) when a high finding stays unfixed, a finding persists across two runs,
  or Haiku asks; at most 3 escalations per Vietnam day. Sonnet's fix request is filed with `fileProposal` as
  `ai_grant` (high priority, approved by the pre-review unless destructive).
- The owner channel gets a silent summary when something was fixed, escalated, or the set of open findings changed;
  the owner is called only for a high finding that was neither fixed nor handed to a fix request.

## Consequences
- About 48 Haiku calls a day (cents). Sonnet only on real trouble, capped.
- New probes are added to `probe()` (pure, tested) with a fix in `fixFindings` only when the fix cannot do harm.
