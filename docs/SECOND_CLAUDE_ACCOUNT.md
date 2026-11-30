# Second Claude account for cloud work

Owner decision 2026-11-21: a second Claude Max account works RT alongside the first, as a second team member on its
own machine. It mostly runs cloud sessions. Since 2026-11-21 (RT-0575) account 2 is on Max like account 1.

## Who carries what (RT-0575)

| Capacity | Carries | When it is out |
|---|---|---|
| Account 1 (Max) | cloud coding sessions of organisation `acme` | account 2 takes every organisation |
| Account 2 (Max) | cloud coding sessions of organisation `sr` (RT itself and the owner's projects) | account 1 takes every organisation |
| Account 3 (Pro, RT-0659) | only project `store-pos` (StorePos), at most 2 sessions | account 2 takes StorePos back |
| Account 4 (Pro, RT-0659) | only project `request-tracking` (RT itself), at most 2 sessions | account 2 takes RT back |
| API key 1 | hub AI, main lane: pre-review, intake, chat, ops agent, splitter | key 2 takes the call |
| API key 2 | off until its credit arrives; then sits between key 1 and key 3 in the failover order | the next key takes the call |
| API key 3 (Kiro, 200 USD, via proxy rt-kiro-proxy) | hub AI, background lane: acceptance check, self-improvement, health check, lessons, signal sweep, condensing, enrichment | key 1 takes the call |

Code work always has an account: an account refused with 429 cools down and the other one works every organisation
until it is back. The hub AI always has a key: a refused key rests and the same call goes to the other key
(`src/ai/client.ts`, `ai_key_failover` in the log). The AI budget is one budget over all keys (ADR 0035).

## How the hub uses it

- `fireStandby` (src/services/cloudDispatch.ts) wakes every routine listed by `fireTargets`: account 1
  (`ROUTINE_FIRE_URL` / `ROUTINE_FIRE_TOKEN`) and, when set, account 2 (`ROUTINE_FIRE_URL_2` / `ROUTINE_FIRE_TOKEN_2`).
- An account that refuses a fire (usage limit 429, outage) is skipped for the rest of the round and logged as
  `standby_fire_failed`; the round fails only when every account refuses.
- Caps follow each account's plan (`ROUTINE_PLAN` for account 1, `ROUTINE_PLAN_2` for account 2: `pro`, `max` or
  `ultra`, default `max`; `PLAN_CAPACITY` in cloudDispatch.ts):

  | Plan | Sessions at once | Wakes per 5-minute round |
  |---|---|---|
  | pro | 2 | 1 |
  | max | 12 | 6 |
  | ultra | 24 | 12 |

  Each account wakes sessions only for its own lane (below), within its own caps. `SESSIONS_PER_PROJECT` stays a
  total, because parallel sessions of one project collide on files, not on quota.
- Usage gates (owner 2026-11-21, `limitHold` in `src/services/accountLanes.ts`): from the account's last reading in
  `claude_accounts`, the hub does not wake an account while its 5-hour window is at 90 % or more (until that window
  resets), nor while its weekly window is at 95 % or more, except in the last 6 hours before the weekly reset, where
  the last 5 % of the week is spent. A held account's lane goes to the other account; the Worker log shows
  `standby_account_held`. An account without a reading is not gated.
- Quota order (RT-0603, `readyTargets` in `accountLanes.ts`): the ready accounts are tried with the one that has the
  most quota left first (lowest of its live 5-hour and weekly percentages); an account without a reading comes after
  those with one. The round's first wake, the runtime probe and the second pass after a 429 therefore go to it.
- Lanes (owner 2026-11-21, `src/services/accountLanes.ts`): while both accounts are ready, account 1 works the
  projects of organisation `acme` and account 2 those of `sr`. Override with `ROUTINE_ORGS` / `ROUTINE_ORGS_2`
  (comma list of org ids). When only one account is set up, or the other is paused after a 429, the ready account
  works every organisation, so nothing waits behind a paused account.
- An account that answers a wake with 429 (usage limit reached) is paused for an hour, or for its `Retry-After` up to
  5 hours (`standby_account_cooling` in the log); its share goes to the other account until then.
- Change a plan later: `printf ultra | npx wrangler secret put ROUTINE_PLAN_2`. Account 1 is on Ultra: `ROUTINE_PLAN`
  was set to `ultra` on 2026-11-21 (RT-0601), so its caps are 24 sessions and 12 wakes per round.
- The owner's account bar shows, per account, the share still left of the 5-hour and weekly windows (`5h còn 40%`,
  `tuần còn 72%`), the reset time and when the reading was taken (`cập nhật 09:55`). With no reading it says
  `máy chưa gửi số` / `chưa nhận số liệu từ máy`, an old reading (over 6 hours) `số cũ, cập nhật …`, never a blank or 0.
- Both routines call the same `/mcp/dispatch`, each with its own dispatch token: `CLOUD_DISPATCH_TOKEN` tells the hub
  the session is account 1's, `CLOUD_DISPATCH_TOKEN_2` account 2's, and the hub hands it work from that account's
  lane. Request, batch and lease rules stay shared; a request is never given to both.

- Repo-keeping sessions (owner 2026-11-21, `src/services/cloudWaiters.ts`): a session that finishes its project's
  work asks again with `{"mode":"batch","project_id":…,"wait":true}`. While idle the hub answers `wait_seconds`
  (100 s) and the session sleeps and asks again, for up to 30 minutes; new requests of that repo go to it instead of
  waking a new session, so the environment setup and bootstrap run once per session, not once per request. Waiting
  sessions count against the account's session cap.

## Setting it up (once)

1. On the second machine, sign in to Claude Code and claude.ai with account 2. In claude.ai settings, connect
   GitHub as `example-org` so the routine can check out and push the repos (the Claude GitHub App is already on them).
2. Create a cloud environment for account 2 with the same settings as account 1's "Full" environment (full
   network access).
3. Copy `~/.config/rt/account2-routine.json` from the iMac (it holds the dispatch token: AirDrop, never chat or
   git). In Claude Code on the second machine run `/schedule`, ask it to create the routine from that file, and
   give it the environment id from step 2.
4. In claude.ai → Routines → "RT cloud dispatch (account 2)" → add an API trigger and generate its token.
5. On the iMac run `scripts/set-account-fire.sh 2` (or the older `scripts/set-second-account-fire.sh`), paste the fire URL and token (the token is hidden) and give
   the plan of account 2 (pro, max or ultra).
6. Check: within 5 minutes the Worker log shows `standby_fired` with `accounts: 2`, and the routine's runs list on
   account 2 shows new sessions.

### Web only (no Claude Code on the second machine)

Everything above can be done in a browser signed in with account 2; nothing needs installing.

1. claude.ai settings → connect GitHub as `example-org`.
2. claude.ai/code → create the environment: name "Full", network access "Full", no environment variables (keys
   reach each session through its one-request pass and the kit), setup script
   `curl -fsSL https://rt.hubsite.example/cloud/bootstrap.sh | bash -s -- toolchains` (caches .NET, Flutter, golangci-lint,
   templ; idempotent, always exits 0).
3. claude.ai/code/routines → New routine: name "RT cloud dispatch (account 2)", model Sonnet (RT-0670), the environment from
   step 2, the 23 repos listed in `~/.config/rt/account2-repos.txt`, no connectors, tools Bash, Read, Write, Edit,
   Glob, Grep, WebFetch, Agent, the prompt pasted from
   `~/.config/rt/account2-prompt.txt` (holds the dispatch token: move both files by AirDrop), schedule hourly at
   minute 37, and an API trigger with its token.
4. Steps 5–6 above on the iMac.

## Third account (RT-0659, ADR 0102)

Since 2026-11-23 (owner) accounts 3 (Pro) and 4 (Max) have no dedicated project: they are overflow and take any work they have room for, the hub balancing by usage. Account 3 was dedicated to StorePos before; set `ROUTINE_PROJECTS_3=store-pos` to restore that. `ROUTINE_PROJECTS_<n>` (comma list of project
ids) overrides the default; set it to an empty string and the account has no lane at all (overflow, rules below).

- A dedicated account is handed and woken only for its projects: `/mcp/dispatch` with its token never returns another
  project (a `project_id` outside its lane answers idle), and the cron round and the event wake fire its routine only
  for work of its projects.
- While a dedicated account is ready, accounts 1 and 2 leave its projects to it (`Lane.skip`). When it is cooling,
  held by its usage gate or not set up, they take those projects again, so nothing stalls behind a paused Pro account.
- Its session cap (2) is held against its own sessions, like an overflow account's.

- Accounts are one list in the hub (`ACCOUNT_IDS` in `src/services/accountLanes.ts`); env names carry no suffix for
  account 1 and `_<n>` for account n. A further account needs only its id in that list, a CHECK migration for
  `claude_accounts` (0096 allows '4') and its secrets.
- Secrets (Worker): `ROUTINE_FIRE_URL_3`, `ROUTINE_FIRE_TOKEN_3` (account 3 is woken only when both are set),
  `CLOUD_DISPATCH_TOKEN_3` (its sessions' bearer at `/mcp/dispatch`; tells the hub they are account 3's),
  optional `ROUTINE_PLAN_3` (default `pro`: 2 sessions at once, 1 wake per round) and optional `ROUTINE_ORGS_3`
  (set it only to give account 3 a lane of its own; then it behaves like accounts 1 and 2).
- Order: the usual quota order (`readyTargets`, most quota left first). An account with more quota left is tried
  before account 3; account 3 only gets the slots it left. Wakes made in the same pass by an account whose lane shares
  work with account 3 are taken off account 3's slots (and account 3's off theirs), so one request never wakes two
  sessions.
- Caps: account 3's 2-session cap is held against its own sessions (its dispatch batches and waiters), in the cron
  round and on the event wake (`wakeOne`), where every wake still starting also counts against it. Its fire cap is
  one per round.
- Lanes of accounts 1 and 2 are unchanged: while both are ready they keep `acme` / `sr`; when one is paused, the other
  takes every organisation, as before. Account 3 being ready does not count as "another account ready".
- Machine for its own AI usage: `cloud-a3` (`CLOUD_MACHINE` in `src/services/cloudAiUsage.ts`); its row on the account
  bar is "TK3", shown as Pro until the hub has its routine.
- Account 4: same secrets with `_4` (`CLOUD_DISPATCH_TOKEN_4`, `ROUTINE_FIRE_URL_4`, `ROUTINE_FIRE_TOKEN_4`), machine
  `cloud-a4`, row "TK4"; its routine's sources are RequestTracking and claude-code-config.
- Install: `scripts/set-account-fire.sh 3` on the iMac (fire URL, hidden token, plan, default pro), then
  `printf '%s' "$TOKEN" | npx wrangler secret put CLOUD_DISPATCH_TOKEN_3` with the token the routine's prompt holds.
  The routine itself is set up as in "Web only" above, signed in with account 3.
- Pause account 3: `npx wrangler secret delete ROUTINE_FIRE_TOKEN_3`.

## Routine theo toolchain (RT-0667)

ADR 0108. Each account can run one extra routine per toolchain, on an environment that installs only that toolchain,
so a woken session does not wait for .NET, Flutter and Go to install when it only needs pnpm. The account's general
routine (above) stays and is the fallback for everything.

- Toolchains: `web`, `dotnet`, `flutter`, `go` (`TOOLCHAINS` in `src/services/toolchains.ts`). Each project has a
  `toolchain` (migration `0103_project_toolchain.sql`, default `''` = not known). Set it with MCP `save_project`
  (`toolchain`, owner or agent; `""` clears, leaving it out keeps it); `list_projects` and `GET /api/projects` show it
  to the owner and the agent.
- Worker secrets of a toolchain routine, same suffix rule as the other account settings (none for account 1, `_<n>`
  for account n), `<TC>` = `WEB`, `DOTNET`, `FLUTTER` or `GO`:

  | Account | URL | Token |
  |---|---|---|
  | 1 | `ROUTINE_FIRE_URL_<TC>` | `ROUTINE_FIRE_TOKEN_<TC>` |
  | n (2, 3, 4) | `ROUTINE_FIRE_URL_<TC>_<n>` | `ROUTINE_FIRE_TOKEN_<TC>_<n>` |

  Example: account 2's .NET routine is `ROUTINE_FIRE_URL_DOTNET_2` + `ROUTINE_FIRE_TOKEN_DOTNET_2`. Install with
  `printf '%s' "$URL" | npx wrangler secret put ROUTINE_FIRE_URL_DOTNET_2` (same for the token; never paste it in chat).
- Which routine is woken (`routineFor`): in the cron round, each wake of an account goes to the routine of the toolchain
  of the next waiting request of its lane that has a free slot (not one a session waiting on its project takes
  itself) and that no earlier wake of the round was for (most urgent first, the order `/mcp/dispatch` hands them out);
  an event wake (`wakeOne`) uses the toolchain of the event's project.
- Fallback: when either secret of that toolchain is missing for that account, or the project has no toolchain, the
  account's general routine (`ROUTINE_FIRE_URL[_<n>]`) is woken, as before RT-0667. Account 1's routine never stands in
  for account 2's. Logs: every successful wake logs `standby_wake` (cron round; with `for_request`) or `event_wake`
  (with `project`), and failed wakes `standby_fire_failed` / `event_wake_failed`, each with `toolchain` (the toolchain
  of the work the wake was for, `''` = none) and `fallback` (`true` = the general routine stood in for it).
- Unchanged and still per account: usage gates, the 429 cool-down (a 429 from a toolchain routine cools the whole
  account), plan capacity (sessions, wakes per round), lanes and dedicated projects. A toolchain routine is the same
  account's quota.
- Dispatch: a toolchain routine's session sends `"toolchain"` to `/mcp/dispatch` (lead.sh adds it when the session has
  `RT_TOOLCHAIN`, a lower-case word). The hub then hands it only requests of projects with that toolchain, in single,
  batch and `project_id` + wait mode; asked to wait on a project of another toolchain it answers idle without waiting,
  so the session ends. Without a toolchain, or with one the hub does not know (logged as
  `dispatch_toolchain_unknown`), every project is eligible, as before.
- Pause one toolchain routine: `npx wrangler secret delete ROUTINE_FIRE_TOKEN_<TC>[_<n>]`; its work goes to the general
  routine.

Environments to create on claude.ai/code, on each account (signed in with that account), one per toolchain group:

| Environment | Toolchain | Setup script installs |
|---|---|---|
| `rt-web` | `web` | corepack (pnpm) on the image's Node |
| `rt-dotnet` | `dotnet` | .NET SDK 10.0 (`dotnet-install.sh --channel 10.0`) and `sqlcmd` (go-sqlcmd) |
| `rt-flutter` | `flutter` | Flutter stable (git clone, `flutter precache`) and Android cmdline-tools |
| `rt-go` | `go` | Go toolchain and `templ` (plus `golangci-lint`) |

Each environment: network access "Full", environment variable `RT_TOOLCHAIN=<group>` (not a secret; it is what the
session's lead.sh reads), and a setup script of this shape (outline; keep it idempotent and ending with exit 0):

```bash
#!/usr/bin/env bash
export RT_TOOLCHAIN=web            # rt-dotnet: dotnet, rt-flutter: flutter, rt-go: go
grep -q RT_TOOLCHAIN ~/.bashrc 2>/dev/null || echo "export RT_TOOLCHAIN=$RT_TOOLCHAIN" >>~/.bashrc
# --- the group's toolchain only ---
# web:     corepack enable
# dotnet:  curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0; install go-sqlcmd
# flutter: git clone -b stable --depth 1 https://github.com/flutter/flutter ~/flutter; flutter precache;
#          Android cmdline-tools into ~/android-sdk
# go:      install the Go toolchain; go install github.com/a-h/templ/cmd/templ@latest; golangci-lint
# --- shared rules, agents, skills and the global MCP connectors (RT-0661) ---
git clone -q --depth 1 https://github.com/example-org/claude-code-config /tmp/claude-code-config 2>/dev/null \
  || git -C /tmp/claude-code-config pull -q --ff-only
bash /tmp/claude-code-config/cloud/install.sh
exit 0
```

Then per account and toolchain: a routine "RT cloud dispatch (account n, <group>)" with the same thin prompt and the
same dispatch token as the account's general routine (the token tells the hub the account; the toolchain comes from
`RT_TOOLCHAIN`), the environment `rt-<group>`, the repos of that group, an API trigger, and its URL and token stored as
the secrets above. A routine left out simply means the general routine keeps that account's work of that toolchain.

## Operating

- Model and effort of a cloud session (checked 2026-11-21, RT-0619): a session the hub wakes through a routine
  (`CLAUDE_CODE_ENTRYPOINT=remote_trigger`) runs the routine's model, Opus (`claude-opus-5-5`, with the Opus fallbacks
  the platform picks when it is unavailable), at effort `medium` (`CLAUDE_EFFORT=medium` in the session). Both come from
  the routine's settings on claude.ai/code/routines, not from this repo; to change them, edit the routine of each
  account and keep the two identical. Since RT-0670 (ADR 0103) every routine runs **Sonnet** (`claude-sonnet-5-5`,
  effort medium; the owner switches it on claude.ai, the routine prompt stays as it is): the hub routes each request
  (`work_routes`, tiers light/standard/hard/critical) and the brief tells the session which model and effort its
  implementer and reviewer subagents must use, so Opus runs only on hard, money, security and data work. The hub's own AI (triage, acceptance check, ops agent) is separate: its
  models are set in `src/ai/models.ts` (Haiku, Sonnet, Opus tiers).
- Account 2's routine also has its own hourly cron (minute 37, account 1 at minute 7) as a fallback if the hub
  cron stops.
- To pause account 2: `npx wrangler secret delete ROUTINE_FIRE_TOKEN_2` (the hub falls back to account 1 alone).
- Both routine prompts are thin (2026-11-21): they fetch https://rt.hubsite.example/cloud/lead.sh and run it with the
  account's dispatch token, then follow its NEXT lines. The workflow lives in that script and in the hub's lead_brief,
  so improving it is a hub deploy; the prompts change only when a token changes. Keep both identical except the token.

## Account bar (RT-0551, ADR 0090)

The owner sees a small bar in the bottom-right corner of every Request Tracking screen. It has one line per account,
for example `TK1 · 5h 42% (reset 14:30) · 7 ngày 63% · TT 05/12`. A part turns amber at 80 % of a limit or 3 days
before billing, and red at 95 % or 1 day before. It is also red while the hub has paused that account after a 429.
A reading older than 6 hours is marked `số cũ`. Click a line for details (plan, lane, machine, reading time) and to
set the label and billing date. `–` collapses the bar to a pill and `×` hides it to a dot. Each browser remembers
the choice. Nobody but the owner gets the bar or its data (`GET/PATCH /api/owner/claude-accounts`).

How readings arrive (RT-0603):

- **Measured result (2026-11-21, prod):** the routine fire endpoint carries no rate-limit headers at all. Every wake
  logged after the deploy (13 wakes of account 2 between 16:25 and 16:30 UTC; the 16:30 round counted as a successful wake) has
  `routine_limit_headers` with `headers: []` and `usage: false`, so the hub stores no reading from a fire. Today no
  path gives the hub or a cloud session the 5-hour and weekly percentages without a Claude credential (see the
  points below), so the bar shows `–` (or the last machine reading, marked `số cũ`) and the hub works on the
  429 → cooling rule: a refused wake pauses that account until its `retry-after` (or the default cool-down) has passed
  (`coolDown` in `accountLanes.ts`, log `standby_account_cooling`).
  `readyTargets` uses the percentages whenever a reading exists (a machine push, or a future fire answer that carries
  the headers); without one the order stays account 1, account 2. To check again later, query Workers Logs for
  `routine_limit_headers` (Cloudflare observability, Worker `request-tracking`); `usage: true` means the readings now flow.

- Each time the hub wakes an account's routine (`fireStandby`, at most every 5 minutes, only when work waits), and the
  fire answer carries Anthropic's
  unified rate-limit headers (`anthropic-ratelimit-unified-5h-utilization`, `-5h-reset`, `-7d-utilization`,
  `-7d-reset`), the hub stores them as that account's reading with machine `hub` (`readLimitHeaders` in
  `sessionRuntime.ts`, `noteFireLimits` in `cloudDispatch.ts`). Only percentages and reset times are kept; the fire
  token stays in the request header and is never stored or logged. A reading is as fresh as the account's last wake;
  an answer with a 5-hour window but no weekly one is not stored.
- Every wake logs `routine_limit_headers` with the names (never the values of other headers) of the rate-limit
  headers the answer carried and `usage: true|false`, so `npx wrangler tail` shows whether the fire endpoint reports
  usage. If it carries none, the bar stays `–` for that account and the hub keeps working on the 429 → cooling rule
  (`standby_account_cooling`) as before.
- Why not the cloud session itself (checked 2026-11-21): a cloud session has no `~/.claude/rate-limits.json`, the
  status line does not run in a headless cloud session, and its diagnostics log has no usage fields. The only other
  way would be calling the usage endpoint with the session's own Claude login, and the sandbox refuses reading that
  credential; a Claude credential must never reach the hub, a log or the kit, so this path is closed.
- The iMac push below is no longer needed (owner 2026-11-21: `~/.config/rt-watcher/claude-account` was removed). It
  still works for a machine that wants to push, and the newer reading wins.

Older path, machine push:

- Claude Code's status line on each machine writes `~/.claude/rate-limits.json` (5-hour and 7-day usage with reset
  times).
- The watcher (`agent/rt_watcher.py`) runs `agent/claude_limits_push.py` at most every 5 minutes. It sends a new
  reading to `POST /api/ingest/claude-limits` with the ingest bearer (`RT_INGEST_TOKEN` or
  `~/.config/rt-watcher/ingest-token`, the same one as the AI usage push). The hub keeps a reading only when it is
  newer than the stored one.
- Each machine must say which account it signs in with. Set `RT_CLAUDE_ACCOUNT=1` on the iMac and
  `RT_CLAUDE_ACCOUNT=2` on the second machine. You can also write the digit to `~/.config/rt-watcher/claude-account`.
  When neither is set, the push stays off and logs `claude_limits_push_off` once.
- A machine without the watcher can push by hand:
  `RT_URL=https://rt.hubsite.example RT_INGEST_TOKEN=... RT_CLAUDE_ACCOUNT=2 python3 agent/claude_limits_push.py`.
- An account used only on the web (no Claude Code) sends no readings. Its line shows `5h –` and `7 ngày –`. Billing
  and the hub's pause still show.
- The billing date has no API. Set it once from the bar: a day of the month, or a specific date for a one-off.
