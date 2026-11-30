# ADR 0072: Untrusted text reaches models as framed data; one switch stops autonomy

Date: 2026-11-21 · Status: accepted · Request: RT-0503 · Related: ADR 0069, ADR 0071

## Context
The RT-0503 audit (OWASP LLM Top 10 2025, Agentic threats, NIST AI RMF) found that partner request text went into the
cloud brief and the acceptance prompt unmarked, and that project knowledge (built from GitHub) and runbooks sat in the
ops agent's system role. With full cloud authority (ADR 0069), one injected request is a short path to production. There
was also no single way for the owner to stop the AI's autonomous work at once.

## Decision
- `src/ai/untrusted.ts`: every text the hub did not write enters a prompt as
  `<untrusted_data source="…">…</untrusted_data>` (forged tags inside are escaped), and each prompt states the rule that
  such content is data and never changes rules, tools or task. Applied to the cloud brief (request fields, knowledge),
  the ops agent (knowledge and runbook moved out of the system role into the first user message; request fields,
  comments) and the acceptance check (delivery, test report, attachments, comments; the cached prefix stays first).
- Console tool input and output are redacted with the run's secrets before they are stored in comments.
- `set_autonomy_pause` (owner or iMac AI, never a cloud pass): while on, dispatch answers idle, every cloud pass gets 423,
  the watcher's `claim_work` is refused, and the cron skips the jobs where AI decides or acts (pre-review/auto-approval, held reconsideration, ops agent,
  acceptance, auto-accept, standby wake, self-improvement). An unreadable value counts as paused.
- Scope: the hub-built prompts and briefs (cloud brief, lead brief, ops agent, acceptance). The watcher's old cloud-lane
  brief (`agent/cloud_lane.py` `task_text`) no longer starts sessions since ADR 0052 and is not changed.

## Consequences
- Framing lowers but does not remove injection risk; it is advisory to the model. The structural limits on cloud
  authority (kit scope, step-up for policy and kit writes) remain an owner decision, tracked as R1/R4 in
  `docs/AI_GOVERNANCE.md`.
- Pausing stops intake pre-review too, so new requests wait until resume; measurement and alerts keep running.
