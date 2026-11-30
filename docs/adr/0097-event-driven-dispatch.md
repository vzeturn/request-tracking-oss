# ADR 0097: event-driven dispatch and a daily 7-day trend scanner

Status: accepted (RT-0522, 2026-11-21). Builds on ADR 0045 (standby cloud dispatch), ADR 0061 (lead batches) and the
repo-keeping waiters of `src/services/cloudWaiters.ts`. Supersedes the unmerged `eventWake` draft of the first RT-0522
attempt (branch commit e51be8a), which fired the routine straight from the action and raced the cron.

## Context
Before this change nothing reacted when work became ready. An approved request, an owner's answer to a wait, or a new
incident sat in D1 until something polled:
- The cron runs every 5 minutes. Its `standby_fire` job wakes a cloud session only once `FIRE_GAP_MS` (4 min) has
  passed since the last wake, so a request could wait up to about 5 minutes.
- A session that was already waiting on the project (`{"wait": true}` on `/mcp/dispatch`) was told to sleep
  `WAIT_POLL_SECONDS` (100 s) before asking again, so even a warm session took up to 100 s.
- The pre-review auto-approval itself also runs on the cron, but that is a decision step, not a handout, and stays there.

The target from the request: an approved request is handed to a session in under one minute, with no new paid product.

## Decision
- **Events.** `src/services/eventBus.ts` puts `{v: 1, kind, request_id, at}` on the Cloudflare Queue `rt-events`
  (binding `EVENTS`). Kinds and where they are produced:
  - `approved`: `applyAction` in `src/services/workflow.ts`, the one path every approval takes (web, MCP, Discord,
    auto-approval).
  - `answered`: `addComment` (the side the work waits on answers, including option and typed answers) and `ownerReply`
    (RT-0553 "request info" taken as an answer), both in `workflow.ts`.
  - `incident`: the `/hooks/alerts/:project/:key` route in `src/index.ts`, when `receiveAlert` opened a new incident.
    Incidents filed by the hub's own signal sweep run inside the cron, which fires the standby routine later in the
    same round, so they need no event.
  - Not produced: hub waits resumed when a blocker closes (`resumeHubWaits`, several requests in one UPDATE); the cron
    takes those as before.
  Publishing runs deferred (`ctx.defer` / `waitUntil`), so it never fails or slows the user's action. A failed send logs
  `event_publish_failed` with the event name and request; the cron catches up. Without the binding it does nothing.
- **Consumer.** The Worker's `queue` handler (`consumeEvents`) acks malformed messages, skips events while autonomy is
  paused (RT-0503) or when no coordinator is bound, and otherwise hands the event to the coordinator. A failed step is
  retried by the queue (`max_retries` 3, 10 s apart); after that the cron's next round still dispatches the request.
- **Coordinator.** A new SQLite Durable Object `DispatchCoordinator` (binding `DISPATCH`, migration tag `v2`, one
  instance named `dispatch`, `src/services/dispatchCoordinator.ts`):
  - Runs every dispatch step one at a time: each event, and the cron's `standby_fire` job (`fireScheduled`), so an
    event and the cron never wake two sessions for the same request. One instance serialises across projects too,
    which per-project instances could not do, since the standby fire counts slots over all projects. Handing out the
    request itself was already atomic (`grant` claims it in D1).
  - Is idempotent per event: the key `request_id:kind:at` is reserved in the object's storage before the step and
    marked done after it. A redelivery returns `duplicate`. A step that throws deletes its reservation so the queue's
    retry runs again; a reservation left by an evicted instance expires after `RUNNING_LEASE_MS` (2 min). Keys are
    pruned after 7 days.
  - The step:
    - The request must still be a candidate of the cron's own query (`candidates`), otherwise `not_ready`.
    - An approved request the ops agent holds is left to it (`ops_hold`).
    - A project with a live waiter has its waiters woken (`waiter_woken`). If none is parked at that moment
      (`waiter_polls`), the miss is remembered and the waiter's next park, for an ask that began before the event,
      returns at once.
    - Otherwise, outside the cron's 4-minute gap, the event runs a full standby round as the cron would.
    - Inside the gap, the event never runs a second full round. A session woken by the last round is counted by the
      round's slot arithmetic only once it holds a pass, so a second round would wake again for the same requests.
      The coordinator therefore keeps the request ids each wake was for (`last_fire` in its storage):
      - a request of a project a recent wake was for is left to that session (`recent_fire`). That starting session
        takes the project's requests in turn, and a lead takes a whole batch, so 5 approvals of one project inside the
        gap wake one session;
      - a project already at `SESSIONS_PER_PROJECT` waits for the cron (`project_full`);
      - any other request gets exactly one session (`woke_one`) of an account whose lane holds its organisation. The
        account's fires must not be held (`firesFor`). Its live sessions (`liveSessions` of its lane) plus the
        sessions still starting must stay under its plan's `sessions`, and all accounts together must stay under the
        sum of their plans' sessions; otherwise it returns `no_room`. Sessions still starting are counted as one per
        project a recent wake was for, since `liveSessions` counts a session only once it holds a pass.
      - after a single wake, the cron's next full round is held until at least `SINGLE_WAKE_HOLD_MS` (2 min) after it,
        and never later than one `FIRE_GAP_MS` after the last full round. A burst of events therefore delays the
        cron's round by at most 4 minutes.
  - If the coordinator is bound but cannot be reached or fails, the cron's `standby_fire` fires directly and logs
    `dispatch_coordinator_unreachable`. The safety net keeps working, at the cost of losing serialisation with events
    for that round.
- **Waiting sessions are held, not slept.** An idle `/mcp/dispatch` ask with `{"wait": true}` parks on a hibernatable
  WebSocket in the coordinator, tagged with its project, for up to `HOLD_MS` (40 s; `lead.sh` gives curl 60 s). An event
  for the project wakes it. The ask then runs again and returns the new request, so a warm session takes an approved
  request within seconds. A hold that saw nothing answers `wait_seconds: 2` (`HELD_WAIT_SECONDS`), so a waiting session
  is nearly always parked. Without the coordinator, or when it cannot be reached or drops the socket, the old 100 s poll
  applies, so a failing coordinator cannot make sessions spin. `lead.sh` needs no change.
- **Trend scanner.** `src/services/trendScan.ts` is a daily cron job, claimed once per Vietnam day
  (`trend_scan_day`). Each scan writes one row per metric in `trend_samples` (migration 0092; `value` NULL = unknown,
  with a note). It fits a least-squares line through the last 14 known samples and looks 7 days ahead. Fewer than 3
  samples means no forecast ("not enough data").

  | Metric | Source | Threshold |
  |---|---|---|
  | `d1_bytes` | `meta.size_after` of a D1 query | 80 % of 10 GB |
  | `r2_bytes` | R2 binding listing, at most 50 pages | 80 % of the 10 GB included |
  | `tls_days_left` | unknown (see below) | 14 days |
  | `ai_daily_usd` | `ai_usage`, last Vietnam day | the tightest daily share of the AI day/week/month caps |
  | `cloud_month_usd` | `cloud_costs` | none: no cloud cost cap exists, so it is reported unknown |
  | `api_error_rate` | `slo_minutes` | the SLO error budget (0.5 %) |
  | `ops_proxy_error_rate` | `ops_proxy_calls` outcomes | 20 % upstream errors |
  | `incidents_per_day` | `alert_incidents` | 10 a day |

  - A metric that crosses opens ONE preventive request in `request-tracking` through `fileProposal`, the service the
    hub's other self-filed work uses (origin `ai_self`, waits for the owner). It is deduped while that request is open
    (`trend_request:<metric>`, plus the proposal's own title dedupe). A certificate does not trend: one reading of 14
    days or fewer files.
  - Unknown is never zero and never an error. A quiet day (under 20 API requests or 20 relay calls), a missing binding
    or no `size_after` is stored as unknown, skipped by the fit, and reported once in the `trend_scan` log line.
  - TLS expiry is unknown: a Worker's `fetch` does not expose the peer certificate, and the hub's only Cloudflare API
    tokens are Access-scoped (`accessSessions.ts`, `accessPeople.ts`), with no SSL read. `certDays` is the seam for a
    future SSL-read token.

## Consequences
- Approved, answered and incident work is handed out in seconds when a session waits on the project, and within the
  routine's start-up time (about 30 to 60 s) otherwise. The cron is unchanged as the safety net, and the hub behaves
  exactly as before while the queue or coordinator is missing.
- Cost stays inside Workers Paid:
  - Queues include 1 M operations a month, and a message is 3 operations (write, read, delete). About 100 events a
    day is about 9 k operations a month, 30 k with every retry.
  - Durable Objects include 1 M requests and 400 k GB-s a month. The cron's fire through the coordinator is 8.6 k
    requests a month. Each held ask is one request about every 42 s per waiting session: up to about 60 k a month per
    session that waits around the clock (waiters end after 30 idle minutes, so far less in practice). Parked sockets
    hibernate, so they bill no duration.
  - The trend scan adds 50 R2 list calls a day at most (Class A, 1 M included) and a few small D1 queries.
- A coordinator outage slows nothing beyond today's behaviour: events retry, the cron fires directly, then dispatches.
- The coordinator is a single instance. Dispatch steps are a few a minute at peak, far below one object's throughput.

## Revision notes
- 2026-11-21 (review rounds 1 and 2): the gap lift for events was replaced by the per-request and per-project wake record
  and the capped single wake above. `liveSessions` in `cloudDispatch.ts` is now exported for that cap (a one-word
  change outside the original file list). The cron falls back to a direct fire when the coordinator fails.

## Operations
- `wrangler queues create rt-events` once before the deploy that carries this change. The DO migration `v2` applies
  on deploy.
- `wrangler d1 migrations apply rt-db --remote` for migration 0092.
- Log lines to read: `event_dispatched` and `event_dispatch_failed` (consumer), `dispatch_event` (coordinator outcome
  per event), `dispatch_coordinator_unreachable` (cron fell back to a direct fire), `event_publish_failed` (producer), `trend_scan` (daily summary).
