# ADR 0020 — Duplicate requests are merged; the pre-review checks compliance

Date: 2026-11-18 · Status: accepted

## Context
The owner asked for two things: duplicate requests should become one, kept on the request that covers more problems;
and the AI on RT must check every request against the law and the standards the products must meet, and must not
accept meaningless requests or ones that would damage the team's credibility.

## Decision
- **Merge** (`services/merge.ts`, `POST /api/requests/:id/merge`, MCP `merge_requests`, staff only, same project):
  the duplicate is cancelled with `merged_into` pointing at the kept request. Its own files, cost (work logs) and open
  tasks move across, and its content is carried over as a comment. The kept request takes the higher priority (and
  severity, for a bug). Everything runs in one D1 batch whose later statements are guarded on both updates; if the
  kept request lost a race, the duplicate is put back and the caller gets 409.
- **Which one stays** (`chooseKeeper`): work under way is never folded away; otherwise the one that covers more
  problems; on a tie, the older one. Only `submitted`, `needs_info` and `approved` requests can be folded away.
- **Pre-review finds duplicates:** the brief lists the project's other open requests with a short description; the
  verdict gains `duplicate_of` (only an id it was shown) and `covers_more`. With `TRIAGE_AUTO_MERGE` not `0`, the run
  merges them as "Trợ lý AI (gộp trùng)".
- **Compliance:** the verdict gains `compliance` (`ok` / `concern` / `violation`) and `compliance_note`. The prompt
  names the rules to check: Vietnamese e-invoice, tax and accounting rules, personal data protection, cybersecurity,
  consumer, advertising and e-commerce law, IP; PCI DSS, OWASP, app store policies; honest conduct (no faked data,
  hidden faults, dark patterns). A violation means reject (or discuss with a compliant alternative); meaningless or
  spam requests are not recommended for approval. A flagged reading pings the owner on Discord and shows a banner on
  the request. The emergency fast track (ADR 0019) now requires `recommendation = approve` and `compliance = ok`.
- MCP instructions tell project sessions to check compliance before implementing and to `set_waiting` owner when a
  request would break a rule.

## Consequences
A wrong duplicate call can be undone by hand only (reopen the cancelled request), so the prompt sets `duplicate_of`
only for requests that ask for the same thing, and work under way is never merged away. The compliance reading is
advice: the owner still decides, but nothing flagged reaches a session without the owner seeing it.
