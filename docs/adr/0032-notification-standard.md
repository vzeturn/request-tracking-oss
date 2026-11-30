# ADR 0032 — Notification standard: notify only when someone must act

Date: 2026-11-19 · Request: RT-0186 · Status: accepted

## Context

The owner found Discord and e-mail notifications harassing. Measured over 24 h of thread events before this change:
task_updated 133, task_added 87, deliver 51, start 46, waiting 45, created by the owner directly 38. Every one of them
posted a Discord thread line that buzzed phones, and most also sent an e-mail to the requester and, on owner-direct
requests, to every partner user of the organisation (followers). A 30-minute throttle on "progress" e-mail only
batched the noise.

## Decision

Every notification has one of three levels (`NotifyLevel` in `src/services/notify.ts`):

| Level | When | Discord | E-mail |
|---|---|---|---|
| `action` | The recipient must do something: answer a question, accept or reopen a delivery, a partner wrote, a check failed | Thread line; pings the owner only when the actor is a partner or the owner is called | Requester; followers too when the actor is not a partner |
| `milestone` | The request changed stage but nobody must act: approve, reject, accept, cancel, merge | Silent thread line (`SUPPRESS_NOTIFICATIONS`, no phone buzz) | Requester only |
| `routine` | Work in progress: start, resume, scheduled wait, tasks, estimates, cost, owner edits, owner-direct creation | No message; the card is redrawn | None (the creation receipt still goes to the requester) |

Step to level (`ACTION_LEVEL` in `src/services/workflow.ts` and the call sites):

- start → routine; approve, reject, accept, cancel → milestone; request_info, deliver, resubmit, reopen → action.
- Waiting on owner or partner → action; scheduled wait → routine.
- Self-check that closes → milestone; one that fails or is audited → action.
- Request created by a partner → default (action, rings the owner); proposal → milestone; owner-direct → routine.
- Content edit by a partner → action; by the owner or AI → routine.
- Auto-accept notice → action.
- Anything not graded falls back to `levelOf`: progress → routine; partner actor or `callOwner` → action; otherwise milestone.

Every thread line that does not ring the owner carries the silent flag. The progress e-mail throttle is removed;
`progress_mailed_at` stays in the schema but is no longer written.

## Rules for adding a notification

1. Name the person who must act. If nobody must act, it is `routine` (refresh the card) or at most `milestone`.
2. Never ping or e-mail for something the recipient caused themselves.
3. Followers receive only `action` items.
4. One event, one message: do not post a separate line for a sub-step the card already shows.
5. A new notify call must pass an explicit `level` and get a test in `test/notify.test.ts`.

## Consequences

Discord threads keep the history of milestones without buzzing; the card stays the live view. Partners on owner-direct
requests hear only when they are needed. Measured noise sources (tasks, start, scheduled waits, owner-direct creations)
no longer produce messages or e-mail.
