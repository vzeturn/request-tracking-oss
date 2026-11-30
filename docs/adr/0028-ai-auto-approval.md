# ADR 0028 — The AI approves routine requests for the owner

Date: 2026-11-18 · Status: accepted · Request: RT-0171

## Context

Every partner request waits for the owner's approval, even routine ones the pre-review (ADR 0009) already judged clear,
compliant and small. Only confirmed emergencies skip that wait (ADR 0019/0020). The owner asked that the AI approve
routine work in their place and keep anything that needs their judgement for them.

## Decision

- **Pure policy** (`src/services/autoApprove.ts`, `decide(verdict, request, policy)`). After `fastTrack` declines, the
  pre-review approves a request only when every guard holds:
  - the recommendation is `approve`, completeness is `ready` and compliance is `ok`
  - `duplicate_of` is null and there are no open questions
  - the tier is in `policy.tiers` (default simple, standard)
  - the estimate is > 0 and ≤ `policy.max_hours` (default 8)
  - neither the request type nor the suggested type is in `policy.exclude_types`
  - the model's new verdict field `owner_only` is false. Missing counts as a hold, so an older reading is never trusted.
  - the keyword backstop finds no sensitive word in the title or description:
    - money, invoices, tax, revenue
    - security, passwords, secrets, permissions, roles
    - bulk or data deletion
    - releases, deploys, go-live
    - contracts, legal
    - Matching is on whole words over NFC text in lower case, with the old tone placement rewritten ("hóa" → "hoá"). "giá trị" and "đánh giá" do not count as a price.
  - the project's policy is enabled

  Each failing guard adds a Vietnamese reason in order of weight; the first one is what the owner reads.
- **Who approves**: the actor `{kind: 'owner', id: 'ai:approver', name: 'Trợ lý AI (tự duyệt)'}` runs the normal
  `approve` workflow step. The note explains why it qualified and ends with "Chủ dự án có thể dừng hoặc huỷ nếu thấy chưa
  đúng." If someone acted first, their step stands: the hub logs a warning and makes no approval.
- **Per-project policy** (`migrations/0028_auto_approve.sql`, table `approval_policy`):
  - Off by default. Settings: tiers, max hours (≤ 40) and excluded types.
  - The owner and agents read and change it through GET/PUT `/api/projects/:id/approval-policy`, in Quản trị → Dự án → Sửa, or with the MCP tool `set_approval_policy`. Partners get 403.
  - Kill switch: env `TRIAGE_AUTO_APPROVE='0'` turns it off for every project.
- **Decision log**:
  - The triage row keeps `owner_only`, `owner_only_reason` and `auto_decision` (JSON `{approve, reasons}`).
  - An approval writes the internal event `ai_auto_approved`, which the owner sees and the partner does not.
  - The Discord announcement adds one line: either "AI đã tự duyệt" or "Chờ chủ dự án: <reason>".
- **Digest**: the daily digest lists requests the AI approved in the last 24 hours, and each request still waiting
  for approval shows its hold reason.

## Consequences

- Routine work starts without waiting for the owner, who still reviews it afterwards and can stop or cancel it.
- Money, security, permissions, releases, customer data, legal matters and strategy always wait. The model's judgement and the keyword list back each other up, so a false hold costs one owner click and a false approval needs both to miss.
- Turning a project on is a deliberate owner choice; nothing changes for projects that do not.

## Amendment (RT-0419, 2026-11-21): the hub approves anything not concerning

The owner asked that requests stop waiting for them unless something is actually worrying.

- **On by default**: every project approves `simple`, `standard` and `hard` work up to 40 h (migration 0067 bumps existing rows).
- **What still waits for the owner**:
  - `owner_only`, now true only for money flows, secrets or passwords, user roles, mass changes to customer data, legal or contract matters, and new spending;
  - one of the narrowed keywords;
  - a compliance violation, or an appeal;
  - an AI recommendation to reject;
  - completeness `blocked`, or a duplicate;
  - a type or size outside the policy.
- **No longer held**:
  - gaps and open questions, which the session asks while it works;
  - the "ask" and "discuss" recommendations;
  - a compliance concern without a written path;
  - `ai_self` requests;
  - deploys, releases, prices and invoices as words.
- **Re-deciding held requests**: the cron job `reconsider_held` re-runs the decision for held requests whose triage was decided under an older rule (`rule` < 2 in `auto_decision`), at most 20 per run.
