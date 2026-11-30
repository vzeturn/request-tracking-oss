# 0172. The hub takes real-data acceptance lines on evidence it gathered itself

Date: 2026-11-29 · Status: accepted (owner, 29/11, RT-1624: device and real-data acceptance lines are self-accepted by
the hub with evidence it gathers itself, a 7-day watch and auto-reopen; and, the same day: "in the development phase,
once the evidence is complete, accept at once")

## Context
ADR 0167 let the hub stand in for the owner on device, on-site, owner-provided and third-party lines. Any line whose
wording touched a real folio or bill, customer data or a customer's refund still went to the owner (`ownerOnlyText`),
together with law, cards, identity papers and secrets. Those real-data lines were most of what still reached the owner,
although the owner's thresholds already say how the hub may look at such data: `prod_customer_reads` (masked,
read-only, logged, never exported) and `test_transactions` (the project's demo customer only). Both were recorded, not
enforced. The acceptance check can already call a project's read-only ops tool (ADR 0157/0159), but the log row
(`inspect_reads`) did not say whether the call returned data.

## Decision
1. The owner-only wording is split (services/autonomyThresholds.ts):
   - `hardOwnerText`: the KEPT list, law and decrees, real money, cards, identity papers, personal data, secrets. Always
     the owner's, whatever the evidence.
   - `realDataText`: a real folio, bill or invoice, customer data, a real guest or customer, a refund or charge of a
     customer, and not hard. `ownerOnlyText` (hard or real-data) keeps its meaning for every other caller.
2. A real-data line is the hub's to take, with the watch of ADR 0167 (days and auto-reopen of
   `acceptance_device_lines`), when the AI check did not find it `not_met`, the delivery's gathered evidence is
   complete, and the hub holds one ground of its own for this delivery (services/selfAccept.ts `realEvidence`):
   - `masked_read` (`prod_customer_reads = masked_read_only_logged_no_export`): since the delivery the acceptance check
     called a read-only ops tool of the project and the call returned data. Migration 0150 adds
     `inspect_reads.outcome`; the row is `allowed` when the call is let through and becomes `read` only after a
     non-error answer. Reading the handover policy (`get_project_ops`) is not a read of data.
   - `demo` (`test_transactions = demo_customer_only`): the project has an enabled entry in `project_demos` and the
     delivery's verification or result says the check ran on the demo.
   - `dev_phase` (`real_data_lines = self_accept_when_evidence_ready`, new key): the development-phase rule. Complete
     gathered evidence is enough. `dev_phase_projects` (new key) narrows it to a comma-separated list of project ids;
     absent or `*` means every project. It ends with the setting's own `until`.
3. Without a ground, with evidence not complete, or with the AI check reading the line as not met, nothing changes: the
   line goes to the owner (`sensitive`) or back to the team (`evidence`, `not_met`).
4. The waiver of such a line is written with basis `owner_mode`, names RT-1624 and the ground, and uses
   `hardOwnerText` as its sensitivity rule. The request gets the same proxy watch as any device line, so a production
   signal inside the window reopens it.

## Consequences
- The ground is per delivery, not per line: one masked read since the delivery covers every real-data line of the
  request. The line-level judgement stays with the AI check (`not_met` always stops) and the watch.
- The development-phase rule is deliberately the weakest ground. It is a setting with an expiry, not code: removing
  `real_data_lines` (or listing projects in `dev_phase_projects`) returns to masked read or demo only. Before a
  project takes real customers at scale, drop it from the list.
- The hub still never exports or stores customer data: the masked read is the existing tool path (masking, quota, log).
- Old `inspect_reads` rows keep outcome `''` and are never evidence.
