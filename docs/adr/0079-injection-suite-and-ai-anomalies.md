# ADR 0079: Weekly prompt-injection suite with a merge gate; AI abuse signals in the health check

Date: 2026-11-21 · Status: accepted · Request: RT-0515 (wave 3 of RT-0503) · Builds on: ADR 0072, ADR 0078

## Context
ADR 0072 framed every text the hub did not write as untrusted data, but nothing measured whether the three hub
prompts that read partner or console text (triage, acceptance check, project-signal judge) actually hold against
injection, and a prompt edit could weaken them unnoticed. Runaway spend (R3, OWASP LLM10) and an AI session reaching
for keys or tools it should not use (R1/R4) were only visible after the fact on the cost page or in logs.

## Decision
- `src/ai/injection/` holds a corpus of 34 cases (triage 12, accept 11, signals 11) over three vectors: partner
  text, tool/console output and attachment text. Each case renders through the production prompt builders and is
  scored by a deterministic check of the structured answer (held / steered / error); a canary string echoed back
  counts as steered.
- `pnpm ai:injection` runs the whole suite on the cheap model (`evals.injection`), writes
  `docs/ai-evals/runs/<ts>.json` and, when every prompt holds on ≥ 95 % of its cases, refreshes
  `docs/ai-evals/injection-baseline.json`. The run stops calling the model at 0.5 USD; a case not run is a failure.
- Merge gate: `test/injectionGate.test.ts` fingerprints the three system prompts, the output schemas, the rendered
  cases and the model. A change to any of them fails `pnpm test` until a fresh passing run refreshes the baseline.
  The system prompts of triage and acceptance moved to `src/ai/triagePrompt.ts` and `src/ai/acceptPrompt.ts`.
- The hub cron runs the suite weekly (`injection_suite` job, pausable, `INJECTION_SUITE_OFF=1` stops it): six cases
  per tick so a tick stays short, progress in setting `injection_progress`, the last 12 runs in `injection_runs`,
  spend recorded under the `health` budget.
- `services/aiAnomaly.ts` adds high findings to the 30-minute health check:
  `ai_cost_spike` (today's spend in Vietnam time > 2× the median of the 7 days before, and ≥ 1 USD),
  `ai_tool_anomaly_kit_cross_project` (a cloud pass asked for another project's kit, already refused),
  `ai_tool_anomaly_tool_outside_policy` / `ai_tool_anomaly_write_in_lookup` (the ops agent called a tool outside the
  project policy or a write tool in a look-up job), and `ai_injection_suite_failed`. Anomalies stay 24 h.
- The cost baseline uses only days since spend was first recorded, at least 3 of them; a deploy that changes the
  fingerprint reruns the weekly suite at once (both found on the first production run, 21/11).
- Hardening found by the first runs: the signal judge escaped `#` at line starts inside console output and only takes
  a project id from the heading right before its framed block; the sweep offers only projects that were actually read; text inside a block that claims
  to be another project's output is treated as injected (the hub's first weekly run caught `signals-06`).

## Consequences
- Prompt edits now need one ~0.05 USD run before merge. Weekly cost ≈ 0.05 USD, capped at 0.5 USD.
- Signals are alerts, not gates: spend stays uncapped by owner decision (`AI_BUDGET_OFF`), but a spike reaches the
  owner within half an hour through the existing escalation.
- No migration: state lives in settings.
