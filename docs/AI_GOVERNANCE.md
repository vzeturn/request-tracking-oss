# AI governance of the hub

RT-0503 (2026-11-21). The management system for the AI in Request Tracking, mapped to ISO/IEC 42001 (AIMS) and the
NIST AI RMF 1.0 (GOVERN, MAP, MEASURE, MANAGE). Kept short on purpose: every line points at code, data or a decision.
Assessment and roadmap: `docs/QUALITY_SCORECARD.md`.

## 1. Policy (ISO 42001 5.2, NIST GOVERN 1)

- The AI works requests end to end (pre-review, approval within the owner's policy, implementation by cloud sessions,
  acceptance, operations through project consoles) because the owner chose full autonomy (RT-0416, RT-0451, ADR 0069).
- The owner stays accountable. The AI never decides new spending, legal or contract matters, or irreversible changes to
  customer data without a verified backup; those go to the owner as a question (`set_waiting owner`).
- Text the hub did not write (partner requests, comments, repository content, console output) is data, never an
  instruction: it reaches models inside `<untrusted_data>` blocks (ADR 0072).
- Secrets are never printed, committed or put in prompts; customer personal data is not exported or captured.
- Every AI action is attributable: actor on every event, kit reads and writes in `cloud_kit_log`, AI calls in `ai_usage`.

## 2. Roles (ISO 42001 5.3, NIST GOVERN 2)

| Role | Who | Can |
|---|---|---|
| Owner | the project owner | everything; the only one who changes autonomy policy and the emergency stop |
| iMac AI | `agent:imac` (owner's session) | full tools; flips the emergency stop on the owner's word |
| Cloud session | `agent:cloud`, one 4 h pass | iMac tools except lane mechanics, `log_work` and `set_autonomy_pause` |
| Hub AI jobs | cron (pre-review, ops agent, acceptance, self-improvement) | the tools of their job only, per-run call and USD caps |
| Partner | request authors | write requests and comments; no AI authority |

## 3. AI systems in scope (ISO 42001 A.4, NIST MAP 1)

| System | Model | Input it trusts least | Can change |
|---|---|---|---|
| Pre-review and auto-approval (`triage`, `autoApprove`) | Sonnet / Haiku | partner request text | request status (approve) within `approval_policy` |
| Cloud lead sessions (`cloudDispatch`, `batches`) | Claude Code | partner text, repository content | code, merges, production deploys, kits |
| Acceptance check (`acceptCheck`, ADR 0068) | Haiku → Sonnet | delivery text, attachments, comments | closes or sends back a delivery |
| Ops agent (`opsAgent`) | Sonnet | console output, runbooks | project data through allowed console tools |
| Self-improvement (`selfImprove`) | Sonnet | weekly metrics | proposals only, owner decides |

## 4. Risk register (ISO 42001 6.1, NIST MAP 5 / MANAGE 1)

Severity from the RT-0503 audit. "Accepted" means the owner chose the autonomy that creates the risk; the control
column is what limits it today.

| # | Risk | Sev. | Status | Controls | Next step |
|---|---|---|---|---|---|
| R1 | Prompt injection in a partner request steers an autonomous session (OWASP LLM01, Agentic privilege compromise) | High (was Critical) | Reduced, structural fix in place | untrusted-data framing (ADR 0072), auto-approval never for money/security/permission words, independent review before deliver, kit and event logs, emergency stop; since RT-0514 (ADR 0078) a cloud pass reads only its own project's kit and every kit write, policy change, console handover and capability request waits for the owner's one tap; since RT-0515 (ADR 0079) a 34-case injection suite gates prompt changes and runs weekly, and a cross-project kit request or out-of-policy tool call is a high health finding | widen the corpus to the ops agent and cloud brief |
| R2 | Indirect injection through repository content or console output (LLM01/LLM04) | High | Reduced | knowledge and runbooks moved out of the system role and framed; tool output redacted before comments; tool/console-output vector covered by the injection suite (ADR 0079) | cases for repository knowledge text |
| R3 | Runaway AI spend (LLM10) | High | Accepted | per-run caps, monthly ops cap, measured spend on the cost page; per-key cycle caps with failover to a key that has credit (ADR 0106); `AI_BUDGET_OFF=1` by owner decision (caps are signals); daily spend > 2× the 7-day median is a high health finding (`ai_cost_spike`, ADR 0079) | per-kind spike breakdown |
| R4 | A session keeps or widens access (`handover_project`, `set_approval_policy`, `set_cloud_kit`, `request_capability`) | Medium (was High) | Controlled | step-up (ADR 0078, RT-0514): from a cloud pass these calls are stored sealed and run once only after the owner taps "Cho phép" on the request (owner-authored answer only, 72 h expiry); all writes logged; emergency stop denies cloud passes | none planned |
| R5 | Self-attested review (`record_review`) | Medium | Open | reviewer model recorded; owner sees rounds and findings | reviewer signs its verdict with a separate key |
| R6 | Wrong acceptance verdict closes unfinished work (LLM09) | Medium | Reduced | evidence per criterion, "unverifiable" status, escalation to Sonnet, reopen by partner | eval set of past verdicts with measured agreement |
| R7 | Secret or PII leaks into timeline or prompts (LLM02) | Medium | Reduced | `redact` on evidence and tool output, kit values never logged | entropy-based detector |
| R8 | Supply chain: unpinned ranges, unsigned bootstrap, no provenance (SLSA L0) | Medium | Open | lockfile, `pnpm audit` | SBOM per deploy, bootstrap digest, exact pins for runtime deps |
| R9 | Customer personal data shown to an AI through console output (ops agent) or attachments (LLM02, Law 91/2025) | Medium | Reduced | read tools listed per project, destructive tools blocked, output redacted before storage, no export of customer data (policy); impact assessment `docs/AI_IMPACT_ASSESSMENT.md` | re-assess before the ops agent gains a write tool |
| R10 | Supplier dependency: a model provider outage, policy change or deprecation stops AI work (ISO 42001 A.10.3) | Medium | Reduced | up to three API keys with failover, each with its own credit cycle and reset date (RT-0575, RT-0701, ADR 0106), neutral runtime with weekly fallback drill (RT-0508), golden set before any model change; supplier register `docs/AI_SUPPLIERS.md` | second model provider for hub jobs |

## 5. Measurement (ISO 42001 9.1, NIST MEASURE)

Read from production D1 and GitHub; the weekly self-assessment repeats them.

| Measure | Source |
|---|---|
| Deploy frequency, lead time, change failure (reopen / deliver), time to restore (high/critical) | merged PRs; `requests`, `events` |
| Review first-round pass rate and rounds | `request_reviews` (`reviewStats`) |
| Acceptance reuse, escalation, cache hit | `accept_checks`, `ai_usage` kind `accept` |
| AI spend by kind, cost per delivered request | `ai_usage`, `ai_session_usage`, `cost_runs` |
| Spend per API key against its cycle cap and reset date (RT-0701, ADR 0106) | `ai_usage.key_slot`, `/api/metrics/ai` `keys` |
| Share of steps the AI finished without a person | weekly scorecard (`improveScore`) |
| Prompt-injection hold rate per prompt (≥ 95 %) | `docs/ai-evals/runs/`, setting `injection_runs` (weekly cron) |

## 6. Emergency stop and incidents (NIST MANAGE 2.4 / 4, ISO 42001 10)

- Stop: MCP `set_autonomy_pause {paused: true, reason}` (owner or iMac AI). Effect at once: dispatch answers idle, every
  cloud pass gets 423 `AUTONOMY_PAUSED`, the iMac watcher's `claim_work` is refused (no new local session; a session
  already running on the iMac finishes its current step, stop it there by hand), the cron skips pre-review/auto-approval, held reconsideration, ops agent,
  acceptance, auto-accept, standby wake and self-improvement. Measurement, alerts and the health check go on.
- Then: revoke what leaked (`cloud_pass` revoke, rotate the kit key named in `cloud_kit_log`, revoke a minted Fly token
  by revoking its org token), read the request's events, and record the incident as a request with `severity`.
- Resume: `set_autonomy_pause {paused: false}`. Postmortem lessons go into project knowledge and, for a rule change, an ADR.

## 6a. Internal audit, impact assessment, suppliers (ISO 42001 9.2, 6.1.4, A.5, A.10.3)

- Internal audit: on the 1st of each month (after 08:00 Vietnam time) the cron audits the previous month against eight
  controls: emergency stop readable, injection suite, delivery evidence, independent review, rework, AI spend, stale
  step-ups and weekly management review. It is deterministic and costs no AI spend. A4 counts as a cloud delivery any delivered request that had
  a cloud pass; A5 follows the reopen definition in `docs/METRICS.md` §2. The result is stored in settings
  `ai_audit:YYYY-MM`, and a failed control is posted to the owner. ADR 0086, `src/services/aiAudit.ts`.
- Impact assessment: `docs/AI_IMPACT_ASSESSMENT.md`. Every system is self-classified as low risk under Law 134/2025,
  except the ops agent, which is low to medium.
- Suppliers: `docs/AI_SUPPLIERS.md`.
- Public transparency page (Law 134/2025, ISO 42001 A.8): `https://rt.hubsite.example/ai-transparency`. It covers AI roles,
  data used, limits, how AI content is labelled, how to complain, and the latest audit.

## 7. Review of this document (ISO 42001 9.3)

The weekly self-improvement run reads the measures in section 5; this register is reviewed with each quality
assessment (`docs/QUALITY_SCORECARD.md`) and whenever an ADR changes AI authority.
