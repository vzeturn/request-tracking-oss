# ADR 0156: Owner waiver of acceptance lines, acceptance sweep and blocker report

- Status: accepted (2026-11-28, RT-1473). Builds on ADR 0154 (evidence), ADR 0155 (repository evidence), RT-1418 / RT-1419 (AI and partner_check gates), ADR 0109 (owner mode).

## Context

26 delivered requests wait for acceptance. Some lines will never get evidence (a device nobody will fetch, a screenshot of a state that is gone) and the project owner is willing to accept them. The gates correctly refuse the team and the system to do this, and nothing let the owner say it once, with a record.

## Decision

- **Waiver tool `waive_acceptance_line`** (`src/services/acceptWaiver.ts`, MCP tool in `src/mcp/waiverTools.ts`, owner and agent). Waives one unmet line of the current AI check (`line`, from 1) or the pending `partner_check`. A reason of 10+ characters is mandatory. It is valid only on a ground of the project owner, checked in this order: the caller is the authenticated owner (`owner_actor`); setting `ai_owner_mode_until` is still running (`owner_mode`); `basis_comment_id` is a comment by the owner (author kind owner) on the request, written after the delivery, that says it accepts (`owner_comment`). Otherwise 403 `NO_OWNER_BASIS`.
- **Never waived:** a line (or partner_check) whose text is about law, money, customer data or the owner-only list of owner mode (`KEPT`, plus `SENSITIVE_EXTRA` in `acceptWaiverStore.ts`), and any request with `owner_hold` (403 `WAIVER_FORBIDDEN`). This is conservative on purpose: a false match leaves the line to the owner's own accept.
- **Audit.** One `acceptance_waivers` row (migration 0141, expand-only: a new table) with basis and reference, one `acceptance_waived` event, a log line. A line waiver also writes an `accept_overrides` row (decision dismissed), so every existing gate already counts the line as met; a partner_check waiver lets the system accept and `confirm_delivery` skip the site-check gate. A waiver counts for the delivery it was made on only (a reopen and new delivery start clean).
- **`confirm_delivery`** treats waived lines as met and closes `accepted`; the stored verification ends with "Dòng được miễn trừ" naming each waived line, reason, basis and actor.
- **Sweep** (`src/services/acceptSweep.ts`, cron job `acceptance_sweep` in the existing 5-minute tick, pausable). Per round, for up to `acceptance_sweep_limit` delivered requests (default 5, max 20, rotating cursor): run the stored acceptance checks, run the AI acceptance check only when the delivery has none and none is running, then accept (by `system:acceptance-sweep`, note lists waived lines) when no blocker is left; else log `acceptance_sweep_blocked` with the exact missing items, only when the text changes. Setting `acceptance_sweep` = `off` (or env `ACCEPT_SWEEP_OFF=1`) stops it; on by default. A failed AI check is not re-run by the sweep (no cost loop).
- **Report** `list_acceptance_blockers` (read only): per delivered request the blockers (`owner_hold`, `waiting_owner`, `ai_check_missing`, `ai_check_no_verdict`, `gate_line`, `partner_check`, `stored_check_failing`, `partner_replied`), each with `waivable`.
- **read_repo_evidence** also opens committed test logs and e2e bundles: text, json, xml, log files named test-report / test-results / junit / vitest / jest / playwright-report / e2e-results under `test-results/`, `e2e/`, `reports/`, `evidence/`, `docs/`, `artifacts/`, never at the root, never a path that looks like a secret, `node_modules` or `.git`. Same audit and limits as ADR 0155.

## Consequences

- The owner (or the AI while owner mode runs) can close delivered work whose last lines have no evidence, with a durable record; law, money and customer-data lines still need a person's own accept.
- Delivered requests with full proof close without waiting for the 3-day rule; the rest say what is missing, so the backlog becomes a short list.
- Owner mode expiring ends the AI's ability to waive; waivers already made stay (they were valid when made).
