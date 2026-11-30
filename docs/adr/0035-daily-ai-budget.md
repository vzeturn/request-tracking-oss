# ADR 0035 — The hub's AI spends at most 2 USD a day, on models just good enough

Date: 2026-11-19 · Status: accepted · Request: RT-0202 (also settles the model choice of RT-0175)

## Context

On 2026-11-18 the hub's AI spent about 6.6 USD: the acceptance check 3.5 (Sonnet, up to six calls with the console's
tools, ~65k input tokens a call) and the pre-review 2.9 (Opus at high effort). Every feature had only a monthly cap of
its own, so nothing bounded a single day. The owner set the target: at most 2 USD a day, cheaper models where they are
good enough.

## Decision

- `AI_DAILY_USD` (default 2) caps everything recorded in `ai_usage` per Vietnam day (UTC+7). Optional work — the
  acceptance check, self-improvement and Discord condensing — stops at half of it; the pre-review, the intake assistant
  and the ops agent stop at the full amount. Monthly caps stay as a second bound.
- The pre-review reads every request on Haiku 5.5 at medium effort. A reading that comes back hard, urgent,
  critical/blocker or with a compliance doubt is read again on `TRIAGE_ESCALATE_MODEL` (default Opus 5.5, medium
  effort; `off` disables), and only while the day's budget allows. The stored reading is the stronger one; its cost
  includes both calls.
- The acceptance check runs on Haiku 5.5 with at most four calls per delivery.
- Over budget, nothing fails: the pre-review waits for the next day, deliveries wait for the owner as before the AI
  check existed, condensing falls back to lead sentences, the intake assistant tells the user to use the form.

## Consequences

- Expected spend on a day like 2026-11-18 drops from ~6.6 to well under 1 USD; the hard cap holds whatever the volume.
- A busy day can leave late requests without an AI reading until the next morning.
- Models and caps stay tunable by environment variable without a deploy of code.

## Update 2026-11-19

The owner wants the hub AI capable and autonomous while it starts out: `AI_DAILY_USD=5`, 10 USD a day for the first
week (`AI_DAILY_OVERRIDE="2026-11-19..2026-11-25:10"`), the acceptance check back on Sonnet 5.5 (`ACCEPT_MODEL`), and
the monthly caps raised (triage and ops 80, acceptance 50) so the daily cap is the bound that holds.

## Update 2026-11-19 (later) — flexible budget

The owner replaced the fixed day cap and its override with a flexible budget: the hub AI may spend 50 USD a Vietnam
week (Monday to Sunday) shared freely between its days, at most 10 USD on any one day and at most 150 USD a Vietnam
month (`AI_WEEKLY_USD`, `AI_DAILY_USD`, `AI_MONTHLY_USD`; those are also the defaults). `dailyBudget` checks all three
windows and reports the one with the least room. Optional work stops a quarter of a day's cap (2.5 USD) before any
window runs out. `AI_DAILY_OVERRIDE` is gone: a busy day now borrows from the quiet days of its week instead.

## Update 2026-11-21 — second API key (RT-0575)

The owner added a second Anthropic API key worth about 100 USD more a month. The defaults rise to 15 USD a day,
75 a week and 250 a month. The key is `ANTHROPIC_API_KEY_2`; `src/ai/client.ts` splits the work in two lanes so
neither key carries everything: the main lane (pre-review, intake, chat, ops agent, splitter — work someone waits
on) starts on key 1, the background lane (acceptance check, self-improvement, health check, lessons, signal sweep,
injection suite, condensing, customer enrichment) on key 2. A key refused for its rate or usage limit, its credit
or its authorisation rests (Retry-After, else 1 minute; 1 hour for billing and auth) and the same call goes to the
other key at once, logged as `ai_key_failover`. One exhausted key therefore never stops the hub's AI. The caps are
one budget over both keys; `AI_BUDGET_OFF` still turns the gate off while keeping the measurement.

## Update 2026-11-21 — third API key (RT-0575, "Kiro" credit)

The owner added a third key with 200 USD of credit while key 2 waits for its credit (it stays unset, so off). The
key is `ANTHROPIC_API_KEY_3`, with an optional `ANTHROPIC_BASE_URL_3` when it belongs to an Anthropic-compatible
gateway (calls then go to that base URL and carry the key as `x-api-key` and as a Bearer token). Keys are tried in
slot order; the background lane starts on the last configured key (key 3 today, so the main lane keeps key 1) and
every refused key fails over as before.

Key 3 is a Kiro API key (`ksk_…`), which speaks Kiro's own format, so it goes through a small proxy the hub owns:
kirocc v0.15.0 (Apache-2.0) on the Fly app `rt-kiro-proxy` (`deploy/kiro-proxy`, scale to zero). The proxy holds the
Kiro key as `KIRO_API_KEY` and accepts only the Bearer `KIROCC_API_KEY`, which the hub sends as its key 3. A gateway
answer that is not a rate, credit or auth refusal (a model Kiro lacks, a proxy fault) passes the call to the next key
without resting the gateway. `scripts/set-kiro-key.sh` installs everything and checks `/v1/models` through the proxy.

The budget now follows the keys that are set (owner, 2026-11-21): each slot has a monthly credit (`AI_KEY_USD_1..3`,
default 150 / 100 / 200 USD) and the month is the sum over the set keys. The week and the day are not an even split:
they get headroom over the average, 1.5 × for the week and 2 × for the day, because spend is uneven from week to week;
the month stays the hard total. Key 1 alone gives 150 / 53 / 10 USD (month / week / day, as before RT-0575); keys 1 + 3
give 350 / 123 / 24; all three 450 / 158 / 30. `AI_*_USD` still override a window, so the fixed values once set on
prod were removed.
## Update 2026-11-21 — the Kiro proxy is private (RT-0575)

The owner's rule: a leaked key alone must not be enough to use a service; only a verified caller may reach it. The
proxy therefore has no public endpoint any more: its Fly public IPs are released, kirocc listens on loopback only, and
the machine opens an outbound Cloudflare tunnel (`rt-kiro-proxy`). The hub Worker reaches it through the Workers VPC
binding `KIRO_PROXY` (service `rt-kiro-proxy`), which only Workers of the owner's Cloudflare account can bind. The
inbound Bearer stays as a second factor. A leaked inbound key or `ANTHROPIC_API_KEY_3` is useless outside that Worker.
The machine stays up (an outbound tunnel cannot wake a stopped machine): shared-cpu-1x, 256 MB. `ANTHROPIC_BASE_URL_3`
is ignored for key 3 while the binding exists. `scripts/set-kiro-key.sh` checks the Kiro key from inside the machine.

## Update 2026-11-22 — per-key cycles (RT-0701)

Superseded in part by ADR 0106: each key now has its own credit (key 1 200 USD, key 2 100, key 3 200) and reset day
(12th / 1st / 1st, Vietnam time); the day and week windows are spread over what each key's cycle has left, and the gate
sums the keys. A spent key rests until its reset and calls fail over to the next key. Overrides and `AI_BUDGET_OFF`
are unchanged.

## Update 2026-11-28 — the Kiro proxy moves to AWS (RT-1513)

The Fly machine (shared-cpu-1x, 256 MB) ran out of memory: the kernel killed kirocc under load. The proxy now runs on
AWS (account credits, ap-southeast-1) as an Auto Scaling group `rt-kiro-proxy` of one t4g.small (2 vCPU, 2 GiB, arm64,
Amazon Linux 2023) over three zones, set up by `deploy/kiro-proxy/aws/provision.sh` (idempotent; a changed
`bootstrap.sh` rolls a new instance in before the old one leaves). systemd runs kirocc (127.0.0.1:8080, 1.5 GiB memory
cap, 1 GiB swap) and a connector of the same tunnel `rt-kiro-proxy`, so the Workers VPC binding `KIRO_PROXY` and the
Worker secrets did not change. Both restart on exit. A one-minute health timer checks kirocc and the connector, restarts
a unit after 3 failed checks, posts to the hub alert hook of `request-tracking` (warning, then critical) and after 10
failed minutes marks the instance Unhealthy so the group replaces it. Every 30 minutes it makes one real 4-token call
through Kiro, so a refused or expired Kiro key shows too. The instance has no inbound rules and no SSH; the admin shell
is SSM Session Manager. Secrets are SSM SecureString parameters `/rt-kiro-proxy/*` read through the instance role
(copy in dl-vault `kv/projects/request-tracking/kiro-proxy`). Binaries are pinned by version and sha256 in a private S3
bucket. `scripts/set-kiro-key.sh` now writes SSM and reloads the proxy through SSM Run Command. Key 3 still fails over
to the direct keys while the proxy is down. The cutover ran both connectors side by side, then stopped Fly. The Fly app
is deleted. Cost: about USD 20 a month (t4g.small USD 15.5, public IPv4 USD 3.6, 10 GB gp3 USD 1), paid from AWS credits.

RT-1647 (2026-11-30): kirocc reports Kiro's `ServiceQuotaExceededException` (`MONTHLY_REQUEST_COUNT`, the plan's
monthly requests spent) as HTTP 502 "upstream API error". The deep probe now reads the kirocc journal on a failed
probe: a spent quota no longer restarts kirocc or opens a warning incident; it posts one info note per spell and the
first passing probe says "Kiro answers again". Key 3 keeps resting in the hub (502 counts toward the 24 h key pause).
