# ADR 0019 — Emergencies confirmed by the AI pre-review go straight to work

Date: 2026-11-18 · Status: accepted

## Context
The owner wants urgent bugs handled at once, but only after the AI has assessed and classified them. Before this, an
urgent request still waited for the owner's approval, the scheduler put work already under way ahead of it, and the
watcher could hold it back when the open sessions filled the room.

## Decision
- **What counts as an emergency** (`isEmergency` in `shared.ts`): priority `urgent`, or a bug with severity `critical`
  or `blocker`. The requester's own choice counts for nothing until the pre-review agrees.
- **Fast track** (`fastTrack` in `services/triage.ts`): after the pre-review applies its classification, a request it
  rates an emergency is approved under the name "Trợ lý AI (khẩn cấp)", with a note giving the AI's reason. Not when the
  request cannot start (`completeness = blocked`, the requester is asked instead) or the AI recommends rejecting it.
  The approval calls the owner on Discord like any audited step; the owner can still stop or cancel it.
  `TRIAGE_FAST_TRACK=0` switches it off.
- **Scheduler:** a confirmed emergency (any status past `submitted`) is planned ahead of work already in progress.
- **Watcher:** due work is ordered by `rank_of` (critical/blocker bugs rank as urgent); a rank-0 request is never held
  back by open sessions or machine load. The weekly ceiling (97%) still applies, and since ADR 0033 the emergency
  ceiling (65% of the machine).

## Consequences
An urgent bug reaches a project session within one triage round (5 minutes) plus one watcher round (about 2 minutes).
A wrong AI rating costs at most one session the owner can stop; a request claimed urgent without merit stays with the
owner, priority lowered by the pre-review.
