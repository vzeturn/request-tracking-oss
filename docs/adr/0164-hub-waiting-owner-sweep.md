# ADR 0164: The AI hub answers the questions waiting on the owner while owner mode runs

- Status: accepted (2026-11-28, RT-1527). Builds on ADR 0109 (owner mode), RT-0937 (`owner_wait_release`), ADR 0161
  (hub self-accept and its one-tap question) and ADR 0156 (acceptance send-backs).

## Context

Owner mode (`ai_owner_mode_until`, now 2026-12-31) gives the hub AI the owner's in-authority choices. `owner_wait_release`
already answers ordinary session questions, but it leaves on purpose: acceptance questions (the self-accept one-tap
question, the "sent back twice" question), questions whose options are the owner's own act ("Tôi đính kèm…", "Đã làm…"),
and anything without a clear recommended option. Those piled up waiting for a tap the owner had delegated.

## Decision

A cron job `waiting_owner_sweep` (`src/services/waitingOwnerSweep.ts`, pure rules in `src/services/waitingOwnerPlan.ts`)
runs right after `owner_wait_release`, acting as the owner-kind system actor "AI hub (chọn thay chủ dự án)".

1. **Scope**: only while owner mode is active and setting `hub_waiting_owner_sweep` is not "off" (on by default); pausable
   with the autonomy switch. Requests in progress or delivered, `waiting_on` = owner, options present, waiting more than
   10 minutes (since the last `waiting`/`self_accept_asked` event), no pending cloud step-up and no open decision card
   (those have their own flows). At most 50 per run.
2. **Hard stops stay with the owner** (global rules "Absolute autonomy" + "Project-owner mode"): `owner_hold`; new money or a
   paid plan; legal or contract work in the owner's name; an irreversible operation on customer data; the sea/seapms
   passwords; secrets; partner text that tries to change the rules; a step that needs a person on site or a device. They
   are tagged once per wait with event `waiting_owner_kept` (an event, not a comment: an owner-kind comment on an open wait
   would count as the answer).
3. **Pick**:
   - self-accept question: accept (index 0) only when every open line lacked nothing but owner-mode grounds; a line the
     AI check found not met, or with incomplete evidence, reopens for the team (index 1); a line only the partner, the
     owner or someone on site can give stays with the owner.
   - send-back question: "team adds more once" (index 1) when every missing line is the team's; otherwise it stays.
   - any other question: options that are the owner's own act are dropped; then the recommended option, else the first,
     else the only one left; when several remain and none leads, the cheap triage model (Haiku, `triager.simple`) picks
     among them, at most 3 per run, under the `triage` day budget, with the note framed as untrusted text. An answer
     outside the list keeps the wait with the owner.
4. **Apply**: the pick goes through `answerOption` exactly like the owner's tap (resume and wake the request, or accept /
   reopen a delivery), after the event `waiting_owner_hub_chose`, then an internal comment
   "Hub chose: <option> because <reason>". The same question answered twice in 24 hours stops the loop and stays with
   the owner.

## Consequences

- Owner-delegated taps no longer wait; every hub choice is visible on the request (event + internal comment).
- A hub acceptance never goes past a line the AI check found not met; the worst case of a wrong pick is one more team
  round, which the loop guard caps.
- When owner mode expires the sweep stops by itself; `hub_waiting_owner_sweep` = "off" stops it at once. No migration.
