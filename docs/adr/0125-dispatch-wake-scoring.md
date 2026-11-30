# ADR 0125: Wake only for a queue, score accounts by forecast, log every wake decision

- Status: accepted (2026-11-24, RT-1044, dispatch 5-star phase 1)

## Context

32.5 % of cloud sessions woke and did nothing. Two causes showed in the logs: the hub woke an account for a lone
ordinary request (one cold session per request, and by the time it asked, a sibling session or another event had
taken the work), and it chose the account by a fixed order (`priority`: 4,3,2,1) or by used share, blind to
how fast an account burns quota and to a window that is about to reset with quota that will expire unused. When a
wake found nothing, nothing recorded which accounts had been considered and why they were or were not woken.

## Decision

1. **Wake threshold** (`min_queue_to_wake`, tuning, default 2, range 1-20). The standby round and the event wake wake
   an account only when the queue of that account's lane (`wakeQueue(lane)`) holds at least that many requests, or one
   of them is urgent (priority `urgent`, severity `critical`/`blocker`, or an incident as RT-0735 defines it), an
   unblocker (`requests.unblocker = 1`, "Gỡ chặn"), or aged (waiting past `aged_minutes`; without this a lone ordinary
   request would never wake). `wakeGate` in `cloudDispatch.ts` decides and names the reason. A held event wake answers
   `held` and the coordinator reports the event as `below_threshold`; the cron round holds without starting its gap, so
   the next round looks again. The single-wake gap (`SINGLE_WAKE_GAP_MS`) is unchanged and still applies to a lone
   request woken recently.
2. **Account score** (`src/services/dispatchScoring.ts`, pure). `scoreAccounts(inputs, tuning, now, options)` gives each
   account a rank, higher is better:
   - base: the tighter window's headroom after the forecast, `100 - (pct + burn per hour x hours to reset)`;
   - boost: a 5-hour window resetting within `reset_soon_minutes` (default 45), or a weekly window within
     `week_reset_soon_hours` (default 6), with quota left beyond the reserve adds `1.5 x usable % x closeness`, so quota
     that would expire is spent first and heavy work goes there;
   - reserve: a window projected to reach `100 - reserve_pct` (default 10, range 0-50) excludes the account for
     ordinary work (`reserve`); urgent work may use it;
   - model lane: an account lacking a model the work needs is excluded (`lane_mismatch`), urgent or not. `modelsOf`
     stays the source (Sonnet-only never gets Opus work, Opus-only accounts do not take Sonnet-only work). An event
     wake now passes its request's route models, so it no longer wakes a Sonnet-only account for Opus work.
   - no reading counts as a neutral base (50), no burn data as 0; `parts` says both.
   Burn is the cloud sessions' recent spend from `ai_session_usage` (`usageEstimate.burnFrom`: last 5 hours for the
   5-hour window, last 24 hours for the weekly one, in points per hour of the plan's window capacity). The hub keeps
   only the latest limit reading per account, so a rate from successive readings is not available.
3. **Policy `scored`** (`dispatchPolicy.ts`). `readyTargets` (now a thin wrapper of `assessTargets`) orders ready
   accounts by score and leaves out the `reserve` ones. `priority` and `balanced` are unchanged and `DEFAULT_POLICY`
   stays `balanced`; the hub switches with the setting `dispatch_policy` = `scored`. The score is computed under every
   policy so the log has it, but only `scored` orders and drops by it.
4. **Wake decision log** (`wakeDecisionLog.ts`). Every standby round and event wake records the queue it saw (waiting,
   urgent, unblockers), the outcome and reason, and per account its score and the reason it was out: `paused`,
   `cooldown`, `silent`, `limit_hold`, `reserve_mode`, `reserve`, `lane_mismatch`, `deferred_near_limit`,
   `priority_fallback`, `below_threshold`, `fires_spent`, `cap_full`, `no_slots`, `fire_failed`. The newest
   `decision_log_keep` (default 200, range 10-500) are one JSON row in `settings` (`wake_decisions`), capped at
   900 KB. A round that finds nothing waiting is not recorded, and neither is the cron gap. A failed write is logged
   (`wake_decision_log_failed`) and never fails a wake. Read with the MCP tool `wake_decisions` (`limit`), and as a
   summary under `wake_decisions` in `routine_metrics`.
5. All new knobs are fields of `dispatch_tuning` (`min_queue_to_wake`, `reset_soon_minutes`, `week_reset_soon_hours`,
   `reserve_pct`, `decision_log_keep`), with defaults and bounds in `parseTuning`, and are listed in the
   `set_dispatch_tuning` schema and description (ADR 0118).

## Consequences

- A lone ordinary request waits for company, up to `aged_minutes` (60 by default) at most; `min_queue_to_wake` = 1
  restores the old behaviour. Tests whose fixtures approve a single ordinary request and expect a wake need
  `min_queue_to_wake: 1` in their tuning.
- With `scored` and every account projected into the reserve, ordinary work waits for a window to reset or the burn to
  fall; `reserve_pct` = 0 is the way out. Urgent work is never held by it.
- "Urgent" has one definition (`URGENT_SQL` in `accountLanes.ts`: urgent priority, critical/blocker severity, or a
  high-priority bug) shared by the wake threshold, the account `reserve` mode, the `scored` policy's reserve and the
  deferral. Urgent work releases an account's reserve only when that account may take it: a dedicated account only for
  its projects, and only when the route's models fit `modelsOf`. The organisation lane is not checked, because which lane
  an account works depends on the other accounts' readiness (`laneFor`), which is being decided there; an urgent request
  of another organisation can therefore release the reserve of an account that would not take it. The wake itself still
  honours lanes, so the cost is a reserve spent slightly early, never work sent to the wrong account.
- A request in progress with no `started_at` ages from its approval time, then its last update (`aged_minutes`).
- The log is one row rewritten per decision: simple and migration-free, but not queryable by SQL and, if two writers ever
  raced (the coordinator serialises them; only the cron's fallback fire is outside it), one entry could be lost.
  A table can replace it if the log grows into an audit trail.
- The burn forecast is only as good as the plan capacity guesses in `usageEstimate` (`usage_cap_<plan>_<5h|7d>` settings
  correct them) and sees only cloud sessions, not interactive use of the same account.
