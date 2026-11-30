# ADR 0041 — The hub's AI decides with grounds: conditional approval, auto-reject with appeal, requester updates

Status: accepted, 2026-11-19 (owner request RT-0234)

## Context
The owner asked the hub's AI to be proactive: analyse each request, answer it, ask for what is missing, turn down a
request that goes the wrong way, falls short of the standard or breaks the law, approve it when it fits, and e-mail the
requester everything they should know — following world standards for the equivalent industry.

Before this ADR the AI already asked for missing information and auto-approved routine work (ADR 0026 and later), but
held every compliance "concern", never rejected, and the approval e-mail said little more than "approved".

## Standards followed
- **ISO/IEC 20000-1:2018 / ITIL 4** (service request and change management): every decision has a recorded reason,
  agreed scope and a planned date; changes to a commitment are communicated.
- **ISO 10002:2018** (complaints handling): a negative decision gives its grounds and a way to have it reviewed by a
  person; the review is not done by whoever decided first.
- **ISO/IEC 42001:2023** (AI management): automated decisions are disclosed as AI-made, logged, bounded by guard rails
  and kill switches, with a human in the loop for high-impact matters.
All four are now in the compliance registry (`src/compliance/standards.ts`).

## Decision
1. **Conditional approval.** A compliance "concern" no longer blocks auto-approval when the reading names a compliant
   path ("Cách làm tuân thủ: …") and the request is not owner-only. The approval note says "duyệt kèm điều kiện tuân
   thủ", the allowed scope and what is cut ("Loại khỏi phạm vi: …"). A "violation" still never auto-approves.
2. **Auto-reject, only when sure.** The model returns `reject_ground` (illegal, out_of_scope, wrong_direction,
   duplicate_done, not_meaningful) and an `alternative`. The hub rejects on the owner's behalf only with a ground, a
   reason, an alternative, `owner_only = false`, no sensitive word (money, security, permissions, releases, legal), not
   an AI-made or owner-made request, the project's approval policy on, and kill switches `TRIAGE_AUTO_REJECT` and
   `TRIAGE_AUTO_APPROVE` not set to `0`. Everything else stays with the owner.
3. **Appeal.** A rejected requester presses "Đề nghị chủ dự án xem lại" (reopen). The request returns to the owner;
   once a request has an `ai_auto_rejected` event the AI never approves, rejects, asks or fast-tracks it again.
4. **Decision e-mails.** Approval and rejection notes carry: decision, reason, scope (or ground and alternative),
   priority, difficulty and hours, planned date, what the requester must do, and the AI disclosure.
5. **Updates that matter.** `requests.told_planned_date` keeps the date last told. The requester is e-mailed when the
   planned date moves later by ≥ 2 days in the nightly replan or ≥ 1 day when the team re-plans, and when a merge raises
   the priority. Earlier dates and small moves send nothing; a first date is recorded silently. Migration 0037 backfills
   the told date for approved and in-progress requests so the change sends no burst.

## Consequences
- Fewer requests wait on the owner; every AI decision is explainable, logged (`ai_auto_rejected`,
  `triage.auto_decision`) and reversible by the owner.
- A wrong rejection costs the requester one click; the owner sees appeals in the pre-review line.
- Gap: a priority the owner edits by hand is not mailed yet (only merges and the AI's own reading are).
