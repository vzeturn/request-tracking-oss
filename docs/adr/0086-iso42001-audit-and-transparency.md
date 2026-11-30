# ADR 0086: monthly AI internal audit and a public AI transparency page

Status: accepted (RT-0525, 2026-11-21). Extends `docs/AI_GOVERNANCE.md` (RT-0503).

## Context
The RT-0503 assessment scored ISO/IEC 42001 at 3.5. The governance document had a policy, roles, systems and a risk
register, but the AI management system was still missing four things:
- an impact assessment (6.1.4, A.5);
- supplier control (A.10.3);
- an internal audit that actually runs (9.2);
- information for interested parties (A.8).

The Vietnamese AI Law (134/2025/QH15, in force 2026-03-01) asks for risk classification and transparency to the people
who deal with an AI system. Partners had no public page saying what the hub's AI does.

## Decision
- **Documents.**
  - `docs/AI_IMPACT_ASSESSMENT.md`: scope, self-classification under Law 134/2025, affected parties, data, oversight
    and residual risk.
  - `docs/AI_SUPPLIERS.md`: Anthropic, Cloudflare, GitHub, Discord, Fly.io, with what each receives, our controls and
    the exit path.
  - The risk register gains R9 (customer data seen by the ops agent) and R10 (supplier dependency).
- **Monthly internal audit** (`src/services/aiAudit.ts`, cron job `ai_audit`).
  - When: the first cron run on or after the 1st at 08:00 Vietnam time audits the previous month.
    The month is claimed whenever it has not been audited yet, so the first run after the deploy (2026-11-21) audits
    October 2026 at once, and November is audited on 2026-12-01. Controls added after a month ended can fail for that
    month; that is recorded as found.
  - Claim: it claims the month in settings `ai_audit_month`, and gives the month back if the run throws.
  - Cost: it is deterministic and makes no model call, so audits cost nothing and cannot be steered by injected text.
  - Controls: each one names its 42001 clause, a value and a fixed threshold. They cover the emergency stop, the injection suite,
    delivery evidence, independent review, rework, AI spend, stale step-ups and weekly management reviews. "Cloud
    delivery" (A4) is a delivered request that has had a cloud pass; A5 uses the reopen definition of `docs/METRICS.md`
    §2, including `self_check` closures.
  - Storage: the result goes to settings `ai_audit:YYYY-MM`, and `ai_audit_latest` points at it. Stored details are
    counts only, never request text.
  - Escalation: a failed control is posted to the owner on Discord. The job is measurement, so it is not stopped by
    the autonomy pause.
- **Public page** `GET /ai-transparency` (`src/services/aiTransparency.ts`).
  - The Worker serves it as one static HTML document, with no sign-in, no scripts, no external requests and a strict
    CSP.
  - It covers the risk class, the AI roles with their models and supervisor, the data used, the limits, how AI content
    is labelled, how to complain and get a review, and the latest audit (control status only).

## Consequences
- 42001 now has evidence for 6.1.4, 8.4, 9.2, A.5, A.8 and A.10.3. The certification-only items (an external auditor,
  a statement of applicability signed by the owner) are not done.
- The audit is only as good as its eight controls: a risk with no measurable control is not audited. New controls are
  added in code with a clause id.
- The page text lives in code, so a role change must update `aiTransparency.ts` in the same PR as the change.
- The classification is a self-assessment and must be re-checked when the Law's implementing decrees list high-risk
  systems.
