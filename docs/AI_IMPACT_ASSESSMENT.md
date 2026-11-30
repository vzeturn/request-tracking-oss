# AI impact assessment of the hub

RT-0525 (2026-11-21). An AI system impact assessment for ISO/IEC 42001:2023 clause 6.1.4 and control A.5. Its risk
classification follows the Vietnamese AI Law (Luật Trí tuệ nhân tạo 134/2025/QH15, in force 2026-03-01).

Related documents:
- The management system: [`AI_GOVERNANCE.md`](AI_GOVERNANCE.md) (policy, roles, systems, risk register).
- Suppliers: [`AI_SUPPLIERS.md`](AI_SUPPLIERS.md).
- Public summary: `/ai-transparency` on rt.hubsite.example.

The assessment is reviewed with each quality assessment, and again whenever an AI system is added, changes model
family, or gains a new kind of authority. The monthly internal audit (ADR 0086) checks that its controls still hold.

## 1. Scope and classification

| System (AI_GOVERNANCE §3) | Who it affects | Decision it makes | Classification (Law 134/2025, self-assessed) |
|---|---|---|---|
| Pre-review and auto-approval | partner staff who file requests | type, priority, approve within the owner's policy | low: a work-queue decision, reversible, owner can reject |
| Cloud lead sessions | partner's software users, through shipped code | code, merges, production deploys | low: software engineering; release safety comes from tests, review and rollback |
| Acceptance check | partner staff | close or send back a delivery | low: the partner can reopen; the reopen goes to the owner |
| Ops agent | partner's project data through console tools | allowed console operations | low to medium: it can change project data, but only through allowed tools; destructive tools are blocked |
| Self-improvement | none directly | proposals only | low |
| Voice transcription (Whisper, Cloudflare Workers AI) | the person dictating a request | none: it writes the transcript only | low |

The hub is not used for decisions about people:
- no hiring, credit, health, biometrics, education or public services;
- no profiling of end customers.

That is why no system falls in the Law's high-risk class. The classification is a self-assessment: the implementing
decree lists for high-risk AI are to be re-checked when published (see §6).

## 2. Affected parties and impacts

| Party | Possible harm | Likelihood | Severity | Main controls |
|---|---|---|---|---|
| Partner organisations | a wrong change ships, or a request is closed while unfinished | medium (rework 10.1 % in 2026-W47) | medium: service disruption at a hotel system | tests, independent review, evidence per criterion, signed bundles, partner reopen |
| End customers of partners (hotel guests, spa members) | their personal data reaches a prompt or the timeline, or a defect touches their data | low | high | AI never exports or captures customer data (governance policy); `redact` on tool output; destructive migrations only after a verified backup |
| Owner | runaway spend, or access widened by an injected session | low | medium | daily/weekly/monthly caps, spend spike finding; one-tap step-up for access-widening calls (ADR 0078); emergency stop |
| Partner staff | they are not told AI decided something | low | low | AI authors are named on every event; public transparency page |
| Society, environment | negligible: small model usage (≈ 23.7 USD of hub AI per week) | – | – | spend caps |

## 3. Data used by the AI

| Data | Source | Personal data? | Handling |
|---|---|---|---|
| Request text, comments, attachments | partner staff, owner | staff names and work e-mails of requesters; no end-customer data is expected | framed as untrusted data (ADR 0072); requester e-mail is not part of any model prompt (`src/ai/`) |
| Repository content | the project's GitHub repository | none expected | read-only, secret-looking paths refused (ADR 0083) |
| Console output | project consoles over MCP | may contain customer records | read tools listed per project; output redacted before it is stored or shown |
| Voice recordings | the person dictating | the voice of that person | transcribed by Workers AI; the transcription step stores nothing (`src/services/transcribe.ts`) |
| Metrics | D1 (`requests`, `events`, `ai_usage`) | none | aggregates only in reports |

No data is used to train a model:
- Anthropic's commercial API terms exclude API inputs from training;
- Workers AI runs inference only.

## 4. Human oversight

- The owner is accountable for every AI system (AI_GOVERNANCE §2) and is the only one who changes autonomy policy.
- The AI keeps no authority over new spending, legal or contract matters, or irreversible changes to customer data
  without a verified backup. These go to the owner as a question.
- Stop and reverse:
  - the emergency stop (`set_autonomy_pause`) halts every AI-acting job at once;
  - a partner reopen sends a closed request back to the owner;
  - deploys roll back through the platform.

## 5. Residual risk and acceptance

The owner accepts the residual risks of the low-risk systems above, on the condition that the controls hold. The monthly
internal audit is how that condition is checked. Each risk with its status is tracked in the risk register
(AI_GOVERNANCE §4); this assessment adds R9 and R10 there.

## 6. Open points

- Re-check the classification against the Law 134/2025 implementing decrees when they are published.
- The ops agent is the one system rated "low to medium". Before it gains any new write tool, re-assess it here.
