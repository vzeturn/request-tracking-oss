# ADR 0158: Kiro credit report and the slot-0 labelling of ai_usage

- Status: accepted (2026-11-28, RT-1182 d + e). Builds on ADR 0106 (per-key AI budget cycles), ADR 0117 (owner
  alerts), RT-0851 (background AI prefers key 3), migration 0140 (`ai_usage.fallback_reason`).

## Context

Key 3 is a Kiro key: 10 000 credits a month (0.02 USD each, 200 USD), reset on the 1st Vietnam time, and credit left
at the reset is lost. On 25/11 the owner saw almost none of it used and asked for (d) the 2178 `ai_usage` rows with
`key_slot = 0` to be labelled correctly and (e) a daily report of Kiro credit used and left, with an alert when the
month's forecast leaves more than 30 % unused.

Production D1 on 28/11 (read-only query): the 2178 slot-0 rows (27.04 USD) run from 2026-11-17T17:10Z to
2026-11-23T01:26Z. Tagging (migration 0101, RT-0701) began at 2026-11-22T11:28:03Z; since then only 6 rows of the
weekly injection suite (kind `health`, a synthesized per-chunk cost with no token counts) were written with 0. Every
call through `anthropicClient` is tagged by `failoverFetch`.

## Decision

1. **Label only what can be proven** (migration `0142_ai_usage_slot0_label.sql`). Before 2026-11-21T11:08:23Z (commit
   fef0ec2, the first code that knew a second key) the hub had only `ANTHROPIC_API_KEY`: those 1564 rows (23.10 USD)
   become key 1. The 614 rows (3.93 USD) from that instant until tagging began, plus the 6 injection
   rows, may have been served by key 1 or by key 3 (the Kiro proxy went live the same evening; the background lane
   started on it, structured calls stayed direct after RT-0520) and the stored model name does not tell them apart, so
   they stay 0, shown as "unattributed". A guess would move numbers the owner reads as facts. The update is idempotent,
   deletes nothing and does not move any budget sum (keyBudget.ts counts slots 0 and 1 to key 1 alike).
2. **Daily Kiro report** (`src/services/kiroCredit.ts`, cron job `kiro_credit`, no model call). Once a Vietnam day after
   08:00 it reads key 3's spend in its cycle, today's spend and the last 7 complete days (fewer early in a cycle), and
   forecasts the cycle as: spend before today + max(today, daily rate) + rate × each day left. The report (credits used
   / left, rate, forecast, surplus %, run-out day, unattributed spend this cycle) is logged (`kiro_credit_report`,
   `owner_notice`), stored in setting `kiro_credit_report` and returned as `kiro` on `/api/metrics/ai`.
3. **Surplus alert through the existing owner channel.** A surplus over the threshold is a call of job `kiro_credit`,
   which `noticeFor` maps to the new playbook `hub_kiro_credit` (owner tier, handling): one toast + push per episode
   (dedupe `hub:kiro_credit`); the next report under the threshold finishes it with a done toast. No alert on a cycle's
   first day (no complete day to read a rate from).
4. **Threshold as a setting with default and expiry** (repo rule "config not hardcode"): `kiro_surplus_alert` =
   `{"pct": 1-100, "until": ISO | ""}`; missing, invalid or past `until` = 30 %.

## Consequences

- Spend is `ai_usage.cost_usd`, the Anthropic token price of each call, converted at 0.02 USD a credit. Kiro meters its
  own credits (the gateway answers haiku with sonnet, etc.), so the report is an estimate; a large gap with the Kiro
  console means the conversion needs its own setting.
- The November report under-counts key 3 by at most the unattributed 3.93 USD; from December every row is tagged.
- On 28/11 key 3 had spent 3.80 USD (about 190 credits, 1004 calls) of its 200 USD cycle, so the first report after
  the deploy alerts.
- The injection suite still writes key 0 for its synthesized cost (a few rows a week); fixing it needs per-call usage
  in the suite and is left out.
- Moving more background work onto key 3 (RT-1182 c) and running Claude Code sessions on Kiro (RT-1182 f) need live
  golden-set / A/B runs and are not part of this decision.
