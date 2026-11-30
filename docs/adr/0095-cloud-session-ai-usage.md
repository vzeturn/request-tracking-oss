# ADR 0095: cloud lead sessions push their own AI usage, tied to the requests they worked

Status: accepted (RT-0605, 2026-11-21). Builds on measured coding-session AI (ADR 0066), lead sessions and dispatch
batches (ADR 0061), the dispatch door and its two account tokens (ADR 0045, RT-0551) and the cloud lead loop
(`web/public/cloud/lead.sh`).

## Context
ADR 0066 measures the AI of coding sessions from Claude Code transcripts: a machine reads its transcripts and pushes
per-session, per-slot token totals to `POST /api/ingest/ai-usage` with `RT_INGEST_TOKEN`; the 8-hour cost rollup prices
them and stores the month's measured AI in `cost_runs`. Only the iMac ever pushed, so `ai_session_usage` held only
`machine = iMac` rows: everything the cloud lead sessions spent on the owner's two Claude accounts was never measured.
A cloud session must not hold `RT_INGEST_TOKEN` (it also opens the cost statement and deploy evidence doors). It does
hold its dispatch token, which names one of the two accounts. The owner also wants to see what each request cost in
measured AI, not only each project.

## Decision
- **Its own door, authenticated by the dispatch token.** `POST /api/ingest/cloud-ai-usage` (`src/index.ts`,
  `src/services/cloudAiUsage.ts`) takes `Authorization: Bearer <dispatch token>`. `accountOfToken`
  (`src/services/accountLanes.ts`) maps it to `account-1` or `account-2`; any other bearer, the ingest token included,
  gets 401. The machine name is derived on the hub: `account-1` → `cloud-a1`, `account-2` → `cloud-a2`. A `machine` in
  the body is ignored.
- **Same storage path as the iMac.** Body `{ records, requests }`. The records go through `ingestSessionUsage`
  unchanged: the same price list, validation, 1,000-row limit and idempotent upsert on (session, day, slot, model), so
  a re-push replaces a row instead of adding to it. At most 50 request codes per push.
- **Attribution only to requests the account was handed.** `dispatch_batches.account` (migration 0089) records the
  account of the bearer that took each batch (`dispatchBatch(..., account)`). A code in `requests` is kept only when a
  batch of that same account holds the request; every other code (another account's, never handed out, not a code)
  is returned in `ignored_requests` and stored nowhere. Each kept request is tied to every session in the push
  (`ai_session_requests`, primary key session + request, so a re-push adds nothing). A record without a project takes
  the project of the kept requests when they share one.
- **Measured AI per request.** `measuredAi` prices projects as before (ADR 0066 rule: list price × max(plan share,
  minimum factor), capped per project). A tied session's part of a project is the project's priced amount × the
  session's share of that project's list price, so the factor and the cap apply as they did; it is split evenly over
  the session's requests and rounded down. `by_request` (request code → VND) is part of the MeasuredAi result, so it
  is stored in each `cost_runs.sources` snapshot, and the owner's cost page trace carries it as `ai_by_request`.
  Sessions without attribution stay at project level. `total_vnd` is unchanged by the split; the sum of `by_request`
  never exceeds it.
- **One source for the push script.** `agent/ai_usage_push.py` gains a cloud mode (`--cloud` or `RT_CLOUD_PUSH=1`):
  it reads the dispatch token from `~/.config/rt-cloud/token`, the request codes from `~/.config/rt-cloud/requests`
  (every code the session was handed, appended by `lead.sh`) and `/tmp/dispatch.json`, collects this machine's
  transcripts for the last `DAYS_BACK` days and posts them. It never prints the token. The hub serves the same file at
  `/cloud/ai-usage-push.py`: the web build emits it from `agent/ai_usage_push.py`
  (`web/vite.config.ts`, the same pattern as the axe-core asset), so there is no second copy to drift.
- **When a session pushes.** `lead.sh` pushes once at the start of every run (before asking for a batch; the time
  counts against its wait budget) and once on every path that ends the session (hub unreachable, idle, unexpected
  answer). A push is bounded (`curl --max-time 30`, `timeout 60`); a failure prints one `ai usage push failed: …` line
  and never stops the loop. A download that is not the script (the web app's page before the build step ships) is
  not run.
- `src/services/sessionRuntime.ts` keeps excluding `machine LIKE 'cloud%'` from the iMac budget cap.

## Consequences
- Measured AI covers cloud work: after one cloud request `ai_session_usage` has `cloud-a1`/`cloud-a2` rows and the next
  `cost_runs.ai_measured_vnd` includes them. The per-request figure exists only for sessions that pushed request codes.
- A leaked dispatch token can now also write usage rows for its account (THREAT_MODEL "leaked token inflates or zeroes
  the measured AI"). The rows are bounded by the same limits, the machine name shows where they came from, and rotating
  the dispatch token closes both doors at once.
- Attribution is coarse: a lead session works several requests at once, so its AI is split evenly, not by effort.
  A request worked by two sessions gets a share of each.
- Batches taken before migration 0089 have `account = ''`; their requests cannot be attributed by a cloud push. The
  usage of 20–21 November 2026 is backfilled separately (RT-0605 part 2).
- Pushes are idempotent, so pushing every run (about every 9 minutes while idle) costs only the scan of the session's
  transcripts.
