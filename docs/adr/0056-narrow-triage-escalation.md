# ADR 0056 — Narrower escalation of the pre-review

Date: 2026-11-20 · Status: accepted · Request: RT-0325 · Narrows: ADR 0035 (escalation rule only)

## Context

ADR 0035 reads every request on the cheap model first and reads it again on `TRIAGE_ESCALATE_MODEL` (Opus) when the
first reading is hard, urgent, critical/blocker or doubtful on compliance. A first reading costs about 0.004 USD, an
Opus reading 0.08–0.31 USD. On 2026-11-19 there were 23 first readings and 18 Opus readings (44 % of all calls,
3.42 USD for the day).

The production rows show where the Opus readings went: 12 of the 18 were proposals the hub files itself
(`system:improver`, "Cấp cho trợ lý AI: …"), flagged `tier: hard` or `compliance: concern` because they grant the AI a
new tool. They follow a fixed template and the owner decides on them anyway; a second reading adds cost, not insight.
Urgency or severity alone (a partner marking a bug urgent) was the other trigger the request named.

## Decision

- Escalate only when the first reading says `tier: hard` or `compliance` is not `ok`.
- Never escalate a request filed by the hub itself (requester `system:*`: improver proposals, alert incidents,
  infrastructure and invoice checks). Its first reading stands, compliance note included.
- Measure again one week after the deploy: share of Opus calls among triage calls (target < 20 %), triage cost per
  request (target < 0.0108 USD, the 9–15/11 level) and owner overrides of the AI suggestions (`recent_triage`).

## Consequences

- Replaying 2026-11-19 under the new rule leaves 2 Opus readings of 25 calls (about 8 %).
- An urgent or critical partner report that is not hard and raises no compliance doubt is read once, on the cheap
  model. If the owner overrides those readings more often, bring urgency back as a trigger for partner requests only.

## Follow-up (RT-0965, 2026-11-24): re-reading on Sonnet instead of Opus — kept Opus

Question: would `TRIAGE_ESCALATE_MODEL` = Sonnet (`claude-sonnet-5-5`) give the same conclusions as Opus
(`claude-opus-5-5`)? Ten recent hard or compliance-doubtful requests (urgent/high, money, login, integration,
cutover; chosen by keyword from the hub list) were read once with each model on the escalation route, with the same
brief and no project knowledge (`scripts/compare-triage-models.ts`). Two readings count as equivalent when
recommendation, tier, compliance and owner_only all agree (what the hub acts on).

| Yêu cầu | Loại/ưu tiên gửi | claude-opus-5-5: khuyến nghị · tier · tuân thủ · owner_only · loại/ưu tiên | claude-sonnet-5-5: như trên | Tương đương |
|---|---|---|---|---|
| RT-0810 | bug/high | approve · hard · ok · - · integration/high | approve · hard · concern · - · bug/high | KHÔNG |
| RT-0958 | feature/high | discuss · hard · concern · owner · integration/normal | discuss · hard · concern · owner · change/normal | có |
| RT-0872 | feature/high | discuss · hard · concern · owner · feature/high | approve · hard · concern · - · feature/normal | KHÔNG |
| RT-0835 | feature/high | approve · hard · concern · - · feature/normal | approve · hard · ok · - · change/normal | KHÔNG |
| RT-0824 | feature/high | approve · hard · concern · - · feature/high | approve · hard · concern · owner · feature/high | KHÔNG |
| RT-0823 | feature/high | discuss · hard · concern · owner · feature/high | discuss · hard · concern · owner · feature/normal | có |
| RT-0468 | feature/high | discuss · hard · concern · owner · integration/normal | approve · hard · concern · - · integration/normal | KHÔNG |
| RT-0933 | feature/normal | approve · hard · ok · - · feature/normal | approve · hard · ok · - · feature/normal | có |
| RT-0932 | bug/high | approve · hard · ok · - · bug/high | approve · standard · ok · - · bug/normal | KHÔNG |
| RT-0911 | feature/normal | approve · hard · ok · - · feature/normal | approve · hard · concern · - · feature/normal | KHÔNG |

Tương đương: 3/10. Chi phí: claude-opus-5-5 1.2193 USD, claude-sonnet-5-5 0.5202 USD.

Decision: **keep Opus.** The bar was 9 of 10; Sonnet matched on 3 (8 when only the recommendation is compared).
It approved two requests Opus sent to `discuss` and dropped their `owner_only` flag (RT-0872, RT-0468), and it
flipped the compliance doubt either way (RT-0810, RT-0835, RT-0911), which is exactly what the escalation exists to catch. The cost gap in this sample is
about 2.3× (0.052 vs 0.122 USD per reading), not 4×, so switching would save less than the request assumed.
The sample is small and one-shot (no repeats, no project knowledge); redo it if Sonnet is upgraded.
Cost per request stays above the 0.0108 USD target; the remaining lever is fewer escalations, not a cheaper model.
