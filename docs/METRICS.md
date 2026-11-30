# Autonomy metrics (RT-0505)

Page: Chỉ số → **Tự hành** (owner only). API: `GET /api/metrics/autonomy?project=&weeks=` (owner only). MCP tool:
`autonomy_metrics {project?, weeks?}` (owner and agent). Code: `src/services/autonomyMetrics.ts` (queries),
`autonomyCalc.ts` (maths), `autonomyDefs.ts` (the wording shown on the page). Everything comes from D1, no AI call.

## Conventions

- **Week**: ISO week, Monday 00:00 to next Monday 00:00 in Vietnam time (UTC+7, no daylight saving). In UTC a week runs from
  Sunday 17:00 to the next Sunday 17:00. A moment exactly on the start belongs to the new week (`start <= t < end`).
- Default 8 weeks (max 26), newest first. The current week is partial; a wait still open is cut at now.
- Times are the ISO strings in `events.created_at` / `requests.created_at`. Hours are rounded to 2 decimals, rates to 4.
  A figure with nothing to count is `null` (never 0).
- Status history is read from `events`: `action:<name>` events (deliver, accept, reopen, ...) and `waiting` / `resumed` /
  `answered`, the same reading as the performance report (`buildHistory` in `performanceCalc.ts`).
- `byProject` has one entry per project with a request or an AI work log in range; `all` is every project (or the one asked for).

## Definitions and SQL to reproduce one week

Replace `:from` / `:to` with the week's UTC bounds, e.g. W47 2026 = `2026-11-15T17:00:00.000Z` .. `2026-11-22T17:00:00.000Z` (written with milliseconds like the stored timestamps, since the comparison is on text).
Add `AND r.project_id = 'p1'` for one project.

### 1. MTTR of incidents (hours)

Incident = `type = 'bug'` and (`priority` in `high`, `urgent` or `severity` in `critical`, `blocker`). Counted in the week of the
incident's FIRST delivery: its first `action:deliver` event, or `requests.delivered_at` when it has none. Value = hours from `requests.created_at` to that event; mean and median shown.

```sql
WITH ev AS (
  SELECT id, request_id, actor, kind, created_at,
         (kind = 'action:accept' OR detail LIKE '%→ Hoàn tất'
          OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')) AS to_acc
  FROM events
  WHERE kind IN ('action:approve','action:reject','action:request_info','action:resubmit','action:start','action:deliver',
                 'action:accept','action:reopen','action:cancel')
     OR (kind = 'self_check' AND (detail LIKE '%→ Hoàn tất'
         OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')))),
dl AS (
  SELECT request_id, created_at AS at FROM ev WHERE kind = 'action:deliver'
  UNION ALL
  SELECT r.id, r.delivered_at FROM requests r
  WHERE r.delivered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM events x WHERE x.request_id = r.id AND x.kind = 'action:deliver')),
fd AS (SELECT request_id, MIN(at) AS at FROM dl GROUP BY request_id)
SELECT COUNT(*) AS n, AVG((julianday(f.at) - julianday(r.created_at)) * 24) AS mean_hours
FROM requests r JOIN fd f ON f.request_id = r.id
WHERE r.type = 'bug' AND (r.priority IN ('high','urgent') OR r.severity IN ('critical','blocker'))
  AND f.at >= :from AND f.at < :to;
```

(The median is the middle value of the same list ordered by hours; with an even count the mean of the two middle values.)

### 2. Reopen / rework rate

Population = requests whose LAST status change is a move to accepted (Hoàn tất) and falls in the week. A move to accepted is an `action:accept` event, any action event whose detail ends with `→ Hoàn tất` (optionally followed by a parenthetical note), e.g. a delivery `Đang xử lý → Hoàn tất (đã tự kiểm tra)` that closes the request by itself, or a `self_check` event with such a detail (the hub's `confirmDelivery`: `Đã bàn giao, chờ nghiệm thu → Hoàn tất (đã tự kiểm tra)`); most production requests close one of these ways. A `self_check` that only asks the partner to check (`Cần đối tác kiểm tra`) changes no status and is ignored. A request reopened or cancelled after that is not in the population.
Reopened = of those, requests that have an `action:reopen` event before that acceptance that came after an `action:deliver` event. `sent_back` = of those, requests with an
`action:reopen` by actor `Trợ lý AI (nghiệm thu)` (the AI acceptance check). Rate = reopened / population.

```sql
WITH ev AS (
  SELECT id, request_id, actor, kind, created_at,
         (kind = 'action:accept' OR detail LIKE '%→ Hoàn tất'
          OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')) AS to_acc
  FROM events
  WHERE kind IN ('action:approve','action:reject','action:request_info','action:resubmit','action:start','action:deliver',
                 'action:accept','action:reopen','action:cancel')
     OR (kind = 'self_check' AND (detail LIKE '%→ Hoàn tất'
         OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')))),
acc AS (
  SELECT e.request_id, e.created_at AS at FROM ev e
  WHERE e.to_acc = 1 AND NOT EXISTS (SELECT 1 FROM ev n WHERE n.request_id = e.request_id
    AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id))))
SELECT COUNT(*) AS closed,
       SUM(EXISTS (SELECT 1 FROM ev x WHERE x.request_id = acc.request_id AND x.kind = 'action:reopen' AND x.created_at < acc.at
                   AND EXISTS (SELECT 1 FROM ev d WHERE d.request_id = x.request_id AND d.kind = 'action:deliver'
                               AND (d.created_at < x.created_at OR (d.created_at = x.created_at AND d.id < x.id))))) AS reopened,
       SUM(EXISTS (SELECT 1 FROM ev x WHERE x.request_id = acc.request_id AND x.kind = 'action:reopen'
                   AND x.actor = 'Trợ lý AI (nghiệm thu)' AND x.created_at < acc.at)) AS sent_back
FROM acc WHERE acc.at >= :from AND acc.at < :to;
```

### 3. Waiting time by who the request waits on

A `waiting` event whose detail starts `Chờ chủ dự án:` / `Chờ bên yêu cầu:` / `Chờ AI hub bổ sung năng lực:` / `Đã đặt lịch:` opens a
wait (owner / partner / hub / scheduled). It ends at the next `waiting`, `resumed`, `answered` or `action:*` event of the request
(or now). For the week, sum the part of each wait inside `[from, to)`: total hours, number of waits, mean = total / number.

```sql
SELECT w.side, COUNT(*) AS waits, SUM(hrs) AS hours, SUM(hrs) / COUNT(*) AS mean_hours FROM (
  SELECT CASE WHEN e.detail LIKE 'Chờ chủ dự án:%' THEN 'owner' WHEN e.detail LIKE 'Chờ bên yêu cầu:%' THEN 'partner'
              WHEN e.detail LIKE 'Chờ AI hub%' THEN 'hub' WHEN e.detail LIKE 'Đã đặt lịch:%' THEN 'scheduled' END AS side,
         (julianday(MIN(COALESCE((SELECT MIN(n.created_at) FROM events n WHERE n.request_id = e.request_id AND n.id > e.id
                                    AND (n.kind IN ('waiting','resumed','answered') OR n.kind LIKE 'action:%')), :to), :to))
          - julianday(MAX(e.created_at, :from))) * 24 AS hrs
  FROM events e WHERE e.kind = 'waiting') w
WHERE w.side IS NOT NULL AND w.hrs > 0 GROUP BY w.side;
```

(Waits that end after `:to` are cut at `:to`; for the current week use now instead of `:to`.)

### 4. Lead time (hours)

For requests whose last move to `accepted` falls in the week (same population as metric 2): hours from `created_at` to that
event. Median and p90 (nearest rank: the `ceil(0.9 * n)`-th value of the ascending list).

```sql
WITH ev AS (
  SELECT id, request_id, actor, kind, created_at,
         (kind = 'action:accept' OR detail LIKE '%→ Hoàn tất'
          OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')) AS to_acc
  FROM events
  WHERE kind IN ('action:approve','action:reject','action:request_info','action:resubmit','action:start','action:deliver',
                 'action:accept','action:reopen','action:cancel')
     OR (kind = 'self_check' AND (detail LIKE '%→ Hoàn tất'
         OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')))),
acc AS (
  SELECT e.request_id, e.created_at AS at FROM ev e
  WHERE e.to_acc = 1 AND NOT EXISTS (SELECT 1 FROM ev n WHERE n.request_id = e.request_id
    AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id))))
SELECT r.id, (julianday(acc.at) - julianday(r.created_at)) * 24 AS hours
FROM requests r JOIN acc ON acc.request_id = r.id
WHERE acc.at >= :from AND acc.at < :to ORDER BY hours;
```

### 5. AI cost per completed request

`ai_cost_vnd` = sum of `work_logs.amount_vnd` with `kind = 'ai'` and `created_at` in the week (per project by `project_id`).
Completed = the population of metric 2 (`closed` in the query). Value = ai_cost_vnd / completed (rounded to a whole dong). The all-projects row also
carries the hub's own AI calls from `ai_usage` (USD, not split by project) and USD per completed request.

```sql
WITH ev AS (
  SELECT id, request_id, actor, kind, created_at,
         (kind = 'action:accept' OR detail LIKE '%→ Hoàn tất'
          OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')) AS to_acc
  FROM events
  WHERE kind IN ('action:approve','action:reject','action:request_info','action:resubmit','action:start','action:deliver',
                 'action:accept','action:reopen','action:cancel')
     OR (kind = 'self_check' AND (detail LIKE '%→ Hoàn tất'
         OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')))),
acc AS (
  SELECT e.request_id, e.created_at AS at FROM ev e
  WHERE e.to_acc = 1 AND NOT EXISTS (SELECT 1 FROM ev n WHERE n.request_id = e.request_id
    AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id))))
SELECT (SELECT COUNT(*) FROM acc WHERE at >= :from AND at < :to) AS closed,
       (SELECT COALESCE(SUM(amount_vnd), 0) FROM work_logs WHERE kind = 'ai' AND created_at >= :from AND created_at < :to) AS ai_cost_vnd,
       (SELECT COALESCE(SUM(cost_usd), 0) FROM ai_usage WHERE created_at >= :from AND created_at < :to) AS ai_usage_usd;
```

### 6. AI self-acceptance rate

Denominator = deliveries in the week: every `action:deliver` event, plus `requests.delivered_at` for a request that has no
`action:deliver` event. A delivery is accepted without a person in two ways, shown separately:
`direct_complete` = the delivery event itself moves the request to Hoàn tất (`… → Hoàn tất (đã tự kiểm tra)`, self-verified), or a closing `self_check` event follows it (before the request's next delivery);
`ai_acceptor` = (not direct) the request's next `action:accept` (before its next delivery) was made by actor
`Trợ lý AI (nghiệm thu)`. `ai_accepted` = direct_complete + ai_acceptor; rate = ai_accepted / deliveries. A delivery not yet
accepted, or accepted by a person or by the quiet-time auto-accept, counts in the denominator only.

```sql
WITH ev AS (
  SELECT id, request_id, actor, kind, created_at,
         (kind = 'action:accept' OR detail LIKE '%→ Hoàn tất'
          OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')) AS to_acc
  FROM events
  WHERE kind IN ('action:approve','action:reject','action:request_info','action:resubmit','action:start','action:deliver',
                 'action:accept','action:reopen','action:cancel')
     OR (kind = 'self_check' AND (detail LIKE '%→ Hoàn tất'
         OR (detail LIKE '%→ Hoàn tất (%)' AND detail NOT LIKE '%→ Hoàn tất (%→%')))),
acc AS (
  SELECT e.request_id, e.created_at AS at FROM ev e
  WHERE e.to_acc = 1 AND NOT EXISTS (SELECT 1 FROM ev n WHERE n.request_id = e.request_id
    AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id)))),
dl AS (
  SELECT request_id, created_at AS at, to_acc FROM ev WHERE kind = 'action:deliver'
  UNION ALL
  SELECT r.id, r.delivered_at, 0 FROM requests r
  WHERE r.delivered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM events x WHERE x.request_id = r.id AND x.kind = 'action:deliver')),
dd AS (
  SELECT d.request_id, d.at,
         (d.to_acc = 1 OR EXISTS (SELECT 1 FROM ev s WHERE s.request_id = d.request_id AND s.kind = 'self_check' AND s.created_at >= d.at
            AND s.created_at < COALESCE((SELECT MIN(n.at) FROM dl n WHERE n.request_id = d.request_id AND n.at > d.at), '9999'))) AS direct
  FROM dl d WHERE d.at >= :from AND d.at < :to)
SELECT COUNT(*) AS deliveries,
       SUM(d.direct) AS direct_complete,
       SUM(d.direct = 0 AND EXISTS (SELECT 1 FROM ev a WHERE a.request_id = d.request_id AND a.kind = 'action:accept'
             AND a.actor = 'Trợ lý AI (nghiệm thu)' AND a.created_at >= d.at
             AND a.created_at < COALESCE((SELECT MIN(n.at) FROM dl n WHERE n.request_id = d.request_id AND n.at > d.at), '9999'))) AS ai_acceptor
FROM dd d;
```

## Notes

- Only events written by the hub count. A request delivered before the events table recorded `action:deliver` falls back to
  `requests.delivered_at` for the delivery time (same as the performance report).
- `docs/PERFORMANCE.md` has the delivery-flow report (medians over a date range); this board is the weekly autonomy view.

## Hub self-handled share (RT-1512)

`autonomy_metrics` returns `hub_easy` next to the weeks: over the last 7 days (rolling, not ISO weeks), the requests
the hub delivered itself over all requests delivered. Code: `hubEasyMetrics` in `src/services/hubEasy.ts`.

- `delivered`: distinct requests with an `action:deliver` event since now − 7 days.
- `hub_delivered`: the same, where `actor_kind = 'agent'` and the actor is the ops agent ("Trợ lý vận hành") or the easy
  lane ("Trợ lý vận hành (hub tự xử lý)").
- `hub_share_pct` = hub_delivered / delivered × 100, one decimal (0 with no delivery).
- `by_class`: `hub_easy_runs` since the same instant, counted by class (grant, alert_quiet, accept_rerun) and state
  (done, handed_off, skipped, failed, queued, running).
- `delivered_by`: the six actors with the most deliveries, to see what moved away from the iMac and cloud sessions.

Baseline before the lane (21–28/11/2026): 963 deliveries, hub 1 (0.1 %), iMac 510, cloud 450.

```sql
SELECT COUNT(DISTINCT request_id) AS delivered,
       COUNT(DISTINCT CASE WHEN actor_kind = 'agent' AND actor IN ('Trợ lý vận hành', 'Trợ lý vận hành (hub tự xử lý)') THEN request_id END) AS hub_delivered
FROM events WHERE kind = 'action:deliver' AND created_at >= :since;
```

## Model router: cost per completed task by task class (RT-1526)

`get_model_router_report` (MCP) and `GET /api/metrics/model-router?days=30` (staff) return the router's mode, the
progress to 50 compared requests, and per task class over the window (code: `byClass`, `modelRouterReport` in
`src/services/modelRouterRun.ts`). Rows are `dispatch_outcomes` granted in the window; `task_class` is copied from the
request's Haiku reading when the hand-over opens (`(none)` = no reading yet).

- `handovers`: ledger rows; `delivered`: rows that ended in a delivery.
- `first_accepted`: delivered, no failed review round, not reopened, and the AI acceptance check of that delivery not
  `fail`/`missing_evidence`; `success_pct` = first_accepted / settled rows (not `open`).
- `cost_usd`: session cost split per request (ADR 0131); `cost_per_completed_usd` = cost_usd / first_accepted
  (null with none): agent + review + rework all land on the same request.
- `tokens`, `reopens`, `accept_checked`, `accept_pass_pct` (pass over checked).
- `decisions`: routings compared, risky ones, `same` (recommendation = route used), `rec_cheaper`/`rec_dearer`, and
  `rec_cost_ratio` = Σ recommended units / Σ used units with model units haiku 0.05, sonnet 1, opus 2, fable 4 (28/11
  price list) times effort low 0.6, medium 1, high 1.6, xhigh 2.4.

```sql
SELECT task_class, COUNT(*) AS handovers, SUM(cost_usd) AS cost_usd, SUM(tokens) AS tokens, SUM(reopens) AS reopens
FROM dispatch_outcomes WHERE granted_at >= :since GROUP BY task_class;
```

## Completion forecast "Dự báo xong" (RT-0518)

Shown on the request page side panel under "Dự kiến bàn giao" for an open request (submitted, needs_info, approved,
in_progress), to the owner and to partners of the request's organisation (same visibility as the planned date). API:
`GET /api/requests/:id/forecast` → `{ forecast: ForecastDto | null }`. Code: `src/services/forecast.ts` (pure `forecast()` +
`loadForecast()`), UI `web/src/pages/detail/ForecastRow.tsx`. Statistics on D1 only, no AI call.

- **Cycle time** of a finished request: from `decided_at` (the latest approval; `started_at` when it was started without
  one; `created_at` when neither) to `delivered_at` (the latest delivery; `closed_at` when it closed without one).
- **Sample**: requests in `delivered` or `accepted`, not merged, delivered (or, without a delivery, closed) in the last 90
  days; at most 5000 rows are read.
- **Pool**: same project and type; under 8 cycles, every project of the same type; under 8 again, everything. A pool is
  also skipped when fewer than 8 of its cycles are at least as long as the time the request has already spent.
- **Conditional on elapsed time**: elapsed = now − start of work (0 while the request waits for approval). Only cycles
  ≥ elapsed count; the remainder `cycle − elapsed` of each is added to now.
- **Range**: P10 – P90 of the remainders with linear interpolation between ranks, so about 80% of similar requests
  finished inside it; P50 is the middle.
  Calendar days in Vietnam time (no holiday calendar).
- **Late**: the P50 day is after `told_planned_date` (the date last told to the partner), or `desired_date` when none was
  told. The reason says whether even the P10 day is already after it.
- **Sample size**: shown as "dựa trên N yêu cầu". When the pool spans every project (`basis = 'all'`) the API sends
  `sample_size: null` to anyone but the owner, since that count is hub-wide; the sentence then has no number.
- No forecast (no row on screen) when the request is not open or no pool has enough data. "Sửa ngày dự kiến" (owner) opens the
  estimate dialog to set the planned date by hand.
- "Bỏ" hides the forecast of that request in this browser only (localStorage); another browser or device still shows it.

# Value per request and weekly report (RT-0524)

Page: Chỉ số → **Giá trị** (owner: everything; a partner or viewer: its organisation only). API:
`GET /api/metrics/value` (latest 50 closed requests with value and calculation) and `GET /api/metrics/weekly-reports`.
Code: `src/services/valueModel.ts` (model + storage), `src/services/weeklyReport.ts` (report). Decision: ADR 0098.

## Value model v1 (no AI)

Computed when a request reaches a terminal status (`accept`, a self-checked delivery, `confirmDelivery`, reject, cancel),
dropped on reopen, and repaired every cron run by `sweepRequestValues` (closed requests without a row, with an older model
version, or closed again after the row was computed). Stored in `request_value`; `method` is the calculation in
Vietnamese with every input and constant, `inputs` the JSON of the fields used.

| Constant | Value | Meaning |
|---|---|---|
| `default_hours` | bug 3, change 2, feature 6, ui 3, report 2, integration 8, data 2, question 0.5 | hours used when `estimate_hours` is empty |
| `automation_share` | 0.6 | share of the work the hub's autonomous flow took off a person |
| `reopen_penalty` / `max_reopens` | 0.25 / 2 | each `action:reopen` lowers every figure by 0.25, counted at most twice |
| `incident_weight` / `bug_weight` | 1 / 0.3 | incident bug (priority high/urgent or severity critical/blocker) / other bug |
| `revenue_at_risk_vnd` | low 300.000, normal 1.000.000, high 5.000.000, urgent 10.000.000 | per incident, by effective priority (blocker → urgent, critical → at least high) |
| `fast_fix_hours` / `decay_hours` / `floor_share` | 24 / 168 / 0.25 | protected share: 1 within 24 h of filing, then linear down to 0.25 over 168 h; unknown delivery time = 0.25 |

The `sqlite` block below is run by `test/weeklyReport.test.ts` against the report's figures.

Formulas (`quality = 1 − 0.25 × min(reopens, 2)`, `took = (delivered_at ?? closed_at) − created_at` in hours):

- `hours_saved = (estimate_hours ?? default_hours[type]) × 0.6 × quality`, 2 decimals.
- `incidents_avoided = weight × quality`, weight 1 / 0.3 / 0 (not a bug).
- `revenue_protected_vnd = weight × revenue_at_risk[effective priority] × speed × quality`, rounded to 1.000 ₫, where
  `speed = 1` if `took ≤ 24`, else `1 − 0.75 × min(1, (took − 24) / 168)`.
- Rejected or cancelled: all 0, `method` says the request was not delivered.

Totals of one week's closed requests (owner scope; add `AND p.org = 'acme'` for a partner):

```sqlite
SELECT COUNT(*) AS closed, SUM(v.hours_saved) AS hours, SUM(v.incidents_avoided) AS incidents,
       SUM(v.revenue_protected_vnd) AS revenue_vnd
FROM requests r JOIN projects p ON p.id = r.project_id LEFT JOIN request_value v ON v.request_id = r.id
WHERE r.status IN ('accepted','rejected','cancelled') AND r.closed_at >= :from AND r.closed_at < :to;
```

## Weekly report

- Week: the last complete ISO week (same convention as above), written from Monday 08:00 Vietnam time. One row per week
  and audience in `weekly_reports` (`owner`, `org:<org>` for every organisation with an active partner account);
  `UNIQUE (week, audience)` + `sent_at` make a re-run send nothing; a failed send is retried on later runs, at most 3
  times, without a new AI call. `settings.weekly_report_done` short-circuits the week once all are settled.
- Figures (code only): requests closed (and accepted), value totals and estimated count, top 5 by revenue then hours
  (code + masked title), cost from `work_logs` in the week (labor + design = `logged_vnd`, `ai` work logs separately, hub
  `ai_usage` USD for the owner only; no cost for an organisation that is not billed through RT, as on the cost page),
  autonomy from the board above for that week (reopened / closed = reopen rate, sent back, self-accept rate, median lead
  time for the owner).
- Narrative: the cheap model (`weeklyReport` job, `HEALTH_MODEL` override, usage kind `report`, under the hub budget)
  writes 3–5 sentences from the figures; it is kept only when it has **no digit and no `@`**, so it cannot state a number
  of its own. Otherwise, or with no key or budget, a fixed template text is used (`prose_source = 'template'`).
- Delivery: owner → e-mail to `OWNER_EMAILS` (the Discord channel was retired, ADR 0116); partner → e-mail to the
  organisation's active partner accounts (test accounts excluded). With no mailbox the report is only stored (`sent_via
  = 'stored'`) and readable on the page.
- Personal data: never requester e-mails or names, tenant names, descriptions or comments. Titles pass `maskPii` (e-mail →
  `[email]`, phone → `[sđt]`, 8+ digits → `[số]`, the request's own tenant and requester names → `[khách]`).

# Hub share, daily (RT-1621, ADR 0173)

`get_ai_growth` → `zero_touch.days[]` and `zero_touch.total` (`src/services/zeroTouch.ts`), per Vietnam day (GMT+7).

| Figure | Definition |
| --- | --- |
| `closed` | requests with `status = 'accepted'` and `closed_at` in the day (every one was approved) |
| `hub_closed` | of those, the ones whose last `action:deliver` event was made by the hub AI (a machine actor that is not a cloud or iMac session); same as `by_worker.hub.closed` |
| `hub_share_pct` | `hub_closed / closed`, one decimal; null on a day nothing closed |
| `hub_share_met` | `hub_share_pct >= hub_share_target_pct` (50) |

A request the hub coded and merged but a session delivered counts for the session.

# AI growth, weekly (RT-1407 slice 4, ADR 0152)

`get_ai_growth` (MCP, team only; `src/services/aiGrowth.ts`). Weeks are Vietnam ISO weeks as above, newest first; the
current week is partial. Hub-wide or one project. Knobs live in the `demo_growth` setting.

| Figure | Definition |
| --- | --- |
| `finished` | requests with `status = 'accepted'` and `closed_at` in the week |
| `ai_finished` | of those, the ones whose last `action:deliver` event has `actor_kind = 'agent'` (an AI session) |
| `first_pass` | AI-finished requests with no `action:reopen` event in their life (never reopened or sent back), over `ai_finished` |
| `cost.ai_vnd_per_rt` | sum of `work_logs.amount_vnd` (`kind = 'ai'`) over each AI-finished request's life, averaged |
| `cost.usd_per_rt` | hub-wide only: `ai_usage.cost_usd` of the week over `ai_finished` |
| `recurring_defects` | bugs filed in the week (not merged duplicates) whose title matches a bug of the same project that was filed within `recurring_days` (default 90) before and already closed when the new one was filed; match = word overlap (Jaccard) of the accent-free, number-free title (`looseText`) of at least `recurring_similarity` (default 0.6) |
| `escaped_defects` | `action:reopen` events in the week by a person (`actor_kind <> 'agent'`) on a request delivered before |

To reproduce `ai_finished` and `first_pass` for one week:

```sql
SELECT r.id,
  (SELECT e.actor_kind FROM events e WHERE e.request_id = r.id AND e.kind = 'action:deliver' ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS deliverer_kind,
  (SELECT COUNT(*) FROM events e WHERE e.request_id = r.id AND e.kind = 'action:reopen') AS reopens
FROM requests r
WHERE r.status = 'accepted' AND r.closed_at >= '2026-11-22T17:00:00.000Z' AND r.closed_at < '2026-11-29T17:00:00.000Z';
```
