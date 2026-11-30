# Cost reconciliation: hub rollup vs SR Cost Calculator (RT-0391)

> Historic: the SR Cost Calculator, its launchd job and chiphi.hubsite.example were retired 2026-11-23; rules are in `COST_BILLING_RULES.md`.

Read 2026-11-21 ~14:45 Vietnam time from production D1 `rt-db` (`cost_statements`, `cost_runs`, `cloud_costs`,
`work_logs`, `ai_session_usage`). Month 2026-11. Amounts in VND unless marked USD.

## Totals

| | Old statement (SR Cost Calculator, generated 2026-11-21 12:46) | Hub (`cost_runs` slot 2026-11-21T08) |
|---|---|---|
| Billed to Acme | 5,937,162 | `logged_vnd` 4,242,000 (all orgs, payable work logs) |
| Basis | per project: AI measured from iMac transcripts (× list-price factor, capped by one Ultra plan), attended labor, machine running cost; cloud from Fly price list | per request `work_logs` (ai/labor/other) + hub-measured Fly cloud (`cloud_costs`) + AI measured from `ai_session_usage` |

## Where they differ

1. **Which projects are billed.** The old statement bills only `acme-checkin` 2,700,095, `harbor-membership` 2,398,700,
   `acme-bfcheck` 83,198 and cloud 757,343; it lists but does not bill `sea-pms` (AI 17.2 M), `pad-order` (21.1 M),
   `spa-membership` (7.1 M), `acme-einvoice` (4.0 M) by its per-project rules. The hub logs per-request work for every
   project (Acme 3,240,705; SR 2,045,000 — SR is shown, not billed).
2. **Cloud scope.** Old: 84.58 USD measured, 28.6 USD billed (Membership, Check-In, shared, Licensing; PMS demo, Spa,
   ShiftWork, E-Invoice, PDA Order marked not billed). Hub: 81.69 USD measured across `app-151` and SR apps, Acme share
   68.06 USD, all counted. The billing rule in memory says "bill all MM apps on Fly (org `app-151`)", which matches the
   hub, not the old flags.
3. **AI measured.** `ai_session_usage` starts 2026-11-19 (pushed by the iMac); AI of 1–18 Nov exists only in the old
   statement. `ai_measured_vnd` was 0 in both runs of 21 Nov because the push arrived after the 08:00 run.

## Decision needed before switching the old system off

Which statement is the invoice basis for November: the old per-project rules (with not-billed projects and cloud
flags), or the hub's per-request logs plus all Acme cloud. Until then chiphi.hubsite.example and launchd
`vn.sr.cost-statement` stay on.
