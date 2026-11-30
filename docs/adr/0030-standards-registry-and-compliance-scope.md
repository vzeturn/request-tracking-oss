# ADR 0030 — Standards registry and compliance that approval cannot waive

Date: 2026-11-18 · Status: accepted · Request: RT-0181

## Context

The triage prompt listed compliance rules by hand and had gone stale: it still cited Decree 13/2023 (personal data,
replaced by Decree 356/2025 from 2026-01-01) and Decrees 123/2020 and 70/2025 (e-invoices, replaced by Decree 254/2026
from 2026-07-01). The acceptance check and the ops agent had no compliance rules at all, and nothing noticed when a text
went out of date. The owner asked for Vietnamese law applied strictly at its latest version, well-known EU and US
standards, and software, UI, image, cybersecurity and digital-safety standards; and that approval never makes a
non-compliant request acceptable: the non-compliant part is cut from the scope and the AI looks for a better compliant way.

## Decision

1. One registry, `src/compliance/standards.ts` (data) + `registry.ts` (helpers). Each entry: id, area, jurisdiction,
   citation, effective date, status (`in_force` / `upcoming` / `proposal` / `superseded`), what it replaces, topics,
   short Vietnamese obligations, `verified_at` and `review_days`. Superseded texts stay listed with `replaced_by` so every
   prompt names them as "do not cite as current". Entries not checked against an official source carry `verified_at: ''`.
2. Prompts read the registry: the triage prompt carries the full digest (static); the acceptance check and the ops agent
   add only the entries the request's text touches (`topicsOf` keyword match), so routine requests stay cheap.
3. Approval does not waive compliance (`COMPLIANCE_DUTY`, shared by every prompt and the MCP instructions):
   - triage writes `compliance_note` as citation + "Loại khỏi phạm vi" + "Cách làm tuân thủ", and its proposed scope and
     criteria already exclude the non-compliant part (adding "Tuân thủ — …" criteria);
   - when the owner approves a request whose latest reading is `violation` or `concern`, a visible comment records the
     cut scope (`services/complianceScope.ts`);
   - the acceptance check adds a failing "Tuân thủ — …" criterion when a delivery built a cut part or shows a breach;
   - the ops agent refuses a non-compliant operation (needs_owner with the compliant way);
   - sessions call the MCP tool `get_standards` before compliance-sensitive work and report in `deliver` what was cut.
4. The registry keeps itself current through the weekly self-improvement loop: `staleStandards` (never verified, past
   review, or upcoming but now in effect) is a signal, and the loop files one "review the standards registry" proposal
   for request-tracking. The review itself is done in a session with web search against official sources (no paid
   web-search tool in the loop, per the AI spend policy).

## Consequences

- One place to update when a law changes; tests fail if a superseded entry is applied or the triage prompt cites an
  outdated text as current.
- The triage prompt is longer (≈5k tokens more per reading). Acceptable: compliance outranks cost here.
- Keyword topic detection can miss a topic; the triage reading (full digest) is the safety net, and its note reaches the
  acceptance check.
