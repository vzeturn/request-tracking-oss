# ADR 0160: The hub settles easy requests itself (hub easy lane)

- Status: accepted (2026-11-28, RT-1512). Builds on ADR 0027 (project ops handover), ADR 0039 (the ops assistant does
  not administer user accounts), ADR 0109 (owner mode), ADR 0122 (gap requests), ADR 0157 (acceptance reads a project
  tool), the signal sweep (RT-0484) and the AI acceptance check (RT-1418).

## Context

The owner asked (RT-1512) that easy requests stop waking iMac and cloud sessions. Production D1, 21–28/11: 963
deliveries, 510 by the iMac, 450 by cloud sessions and 1 by the hub's ops agent. 246 of the requests were filed by the
AI itself (`origin = 'ai_grant'`); 114 of them are "Cấp cho trợ lý AI: ..." gap requests (`raiseGap`) listing what an
acceptance or ops run lacked, most often a read tool of the project's console that the console already has but the
handover did not list. Each took a session wake-up to add a name to `read_tools`. Alert requests from the signal sweep
also wait for a session after the signal stopped, and an acceptance check that ended without a verdict (model error,
the Kiro proxy down on 28/11) stays "failed" until someone runs it again.

## Decision

A cron job `hub_easy` (every 5 minutes, before `ops_agent`, pausable with the autonomy switch) settles three classes
with no model call of its own. Every attempt is a row of `hub_easy_runs` (migration 0143: class, round key, state,
reason, detail) and a `hub_easy_run` log line.

1. **grant**: an approved `ai_grant` request titled "Cấp cho trợ lý AI: ..." of a project with an ops handover. The
   watchers' `claim_work` and the dispatcher skip it for `hub_easy_hold_minutes` (15) after approval (`hubEasyHold` in
   `opsHold`), so the hub tries first. It lists the console's tools and grants, per item, only a tool the console lists
   that reads: the name reads (a write word wins) or the console marks it read-only and not destructive, and it is not
   blocked, not a write tool, not `library_account_action` or another AI-blocked tool. A repo item is met when the hub's
   shared kit has `GH_TOKEN`. An item asking for unmasked data, a password, a key or write access is never granted. The
   grant is a normal `handoverProject` (new version, change note naming the request); the hub checks the granted tools
   are visible to the read-only path, queues an acceptance re-run of the blocked request, logs the work (0.1 h, 0 VND),
   starts and delivers with a numbered verification. When any item is left, nothing more is done: one internal comment
   lists what was granted and what is left, the claim is released and the request goes to the sessions as before.
2. **alert_quiet**: an approved, unclaimed alert request filed by a source in `hub_easy_alert_sources` (default the
   signal sweep only; the Fly log scan can be added) whose incidents stopped `hub_easy_alert_quiet_hours` (24) ago, while
   the sweep still reads the project (a read within 3 hours) and no signal of the project is muted. Critical or urgent
   alerts, in-progress or waiting requests and the iMac-only ones are left alone. Delivered with the place checked and
   the last alert time (GMT+7); the reopen path stays if the signal comes back.
3. **accept_rerun**: a delivered request whose current AI check ended `failed` more than `hub_easy_rerun_minutes` (30)
   ago is checked again, at most `hub_easy_accept_retries` (2) times per delivery, plus once after a grant unblocked
   it. A re-run refused for budget, no key or switched off stays queued (24 hours at most).

The knobs live in `dispatch_tuning` with defaults; `hub_easy_until` makes an override expire (then the defaults apply).
`hub_easy_classes: []` switches the lane off. Read-only lookups need no new path: the pre-review's `handling = 'ops'`
already sends them to the ops agent.

**Metric**: `autonomy_metrics` returns `hub_easy {days, delivered, hub_delivered, hub_share_pct, by_class,
delivered_by}` over the last 7 days: deliveries (`action:deliver` events) whose actor is the ops agent or the easy lane,
over all deliveries (docs/METRICS.md).

## Safety

Never: money, customer data, passwords (sea/seapms included), keys or secrets (outputs are redacted), user accounts
(ADR 0039), deploys, write tools, blocked tools. Requests on `owner_hold` or marked iMac-only are skipped. The text of a
request is data: it can only name tools; what is granted is decided by the console's own list and the handover policy.

## Consequences

- Most gap requests close in one cron tick without a session. Items the hub cannot meet still reach a session, with a
  note that saves it the reading.
- An alert that went quiet is delivered rather than left open; if the cause is still there the next sweep files or
  reopens it, so the cost of a wrong close is one more alert.
- One more cron step; it makes no model call except the acceptance re-run it triggers, which runs under the acceptance
  check's own budget.
