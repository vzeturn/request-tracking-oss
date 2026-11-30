# 0165 AI cost policy: pre-wake work check, Opus cap on open floors, effort for often-reopened classes

Status: accepted (shadow by default) · 2026-11-28 · RT-1532 (from the RT-1530 cost review)

## Context

RT-1530 measured that about 29% of cloud sessions end tied to no request (woken for work that was gone or never
there), that Opus still builds or reviews routes whose floor is open (the bandit, RT-1045, explores up to Opus on
unlocked routes), and that some request classes are reopened often, which costs a second session.

## Decision

One runtime setting `ai_cost_policy` with three levers, each `off | shadow | on` (default shadow for all). A switch
that is not shadow needs an expiry (`until`, set by `set_ai_cost_policy` from `days`, default 30, at most 90); past
it, or without it, every lever reads as shadow. Shadow computes and logs what the lever would do and changes nothing.

1. `idle_check` (`src/services/wakePrecheck.ts`): right before the hub wakes a session (standby round in
   `fireStandby`, event wake in `wakeOne`), code asks whether the wake still has work: the request the wake is for is
   still a dispatch candidate of the account's lane; a standby wake for no request has none; an event wake without a
   request needs a free slot (`wakeSlots`). On skips the wake (decision log reason `no_work_precheck`); shadow logs
   `wake_precheck_shadow` and the account's `precheck: would_skip:<reason>` in `wake_decisions`. A failed check is
   logged and the wake goes ahead.
2. `opus_cap` (`src/services/aiCostPolicy.ts`, applied last in `routeAndRecord`): a route whose floor is neither
   locked (ADR 0135) nor risky by the RT-1526 risk floor (whatever the model router's mode) runs Sonnet at high effort
   at least, with a Sonnet reviewer, instead of Opus. Locked and risky floors are never lowered.
3. `reopen_effort`: delivered hand-overs of the last `window_days` (default 30) in `dispatch_outcomes` give a reopen
   rate per task class and per request type; a class with at least `min_samples` (default 5) deliveries and a rate
   of at least `reopen_rate` (default 0.25) is often reopened, and its work runs one effort step higher (xhigh stays).
   The task class decides when it has enough deliveries, else the request type. Raising is allowed on locked floors.

MCP `set_ai_cost_policy` (owner, or the iMac AI on the owner's word): mode for all levers or one, days, thresholds;
without mode it returns the status with the often-reopened classes.

## Consequences

- Shadow first: the logs (`wake_precheck_shadow`, `ai_cost_policy_shadow`) show how many wakes and routes would
  change before any lever is switched on; each lever can be switched on alone.
- The Opus cap and the effort raise run after the bandit and the project cost cap, so they bound what those chose.
- `wakeGate` and `wakeSlots` moved to `src/services/wakeSlots.ts` (re-exported from cloudDispatch) to keep
  `cloudDispatch.ts` under 800 lines.
