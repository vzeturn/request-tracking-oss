# Orca-inspired improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Ship six small, flag-gated features borrowed from Orca that each shorten a measured RT loop.
**Architecture:** Extend the existing Worker hub (src/services, src/routes, evidenceItems), React web app (web/src/pages) and iMac agent (agent/*.py). No new service.
**Tech Stack:** TypeScript (Worker, React), Python agent, SQL migrations, wrangler deploy via scripts/deploy.mjs.
**Spec:** docs/superpowers/specs/2026-11-28-orca-inspired-improvements-design.md

## Global Constraints
- Create one RT request per feature (admin work is not billed); work from the RT's repo_path in a worktree.
- Each feature behind runtime setting `orca_f<N>_enabled`, default off, with expiry. Files ≤800 lines. Parameterized SQL. Migration: unique number, lock_timeout.
- Tests: change-scoped only (vitest for src/web, python -m pytest agent/test_*.py). Deploy through the repo gate; batch deploys; hub AI approves.
- PII: redact before storing any captured DOM, CSS or screenshot; no real guest data in tests.

## Review Focus
- F2 capture on a page with guest names/emails → stored item has them redacted.
- F1 notes on a line removed by a later delivery → note shows as outdated, not lost.
- F3 expired or reused answer link → rejected with a clear message, no state change.
- F4 variant fails or times out → compare continues with the rest, never blocks the request.
- F6 cleanup after a crashed agent → port block and scratch DB are reclaimed.

## Order (by dependency and value)
Task 0 baseline → F3 audit → F1 → F2 → F5 → F6 → F4.

### Task 0: Baseline and requests
**Files:** docs/outcome-baseline.md (iMac ~/.claude/docs) · RT requests
- [ ] Create six RT requests (F1–F6) with the metric and target from the spec; link them to this plan.
- [ ] Record today's baseline for rework rate, missing-evidence bounce and owner wait (get_performance, autonomy_metrics) in the requests.

### Task 1: F3 audit and one-tap answer link
**Files:** Modify src/services/ownerAlerts*.ts (find with `rg -n set_waiting src`), Create src/routes/ownerAnswer.ts, Create web/src/pages/OwnerAnswer.tsx, Test test/services/ownerAnswer.test.ts
**Interfaces:** Produces `createAnswerLink(requestId: number, ttlMinutes: number): Promise<string>` and `POST /a/:token {optionIndex:number}`.
- [ ] Audit: list what Discord alerts and Device.tsx already do for waiting_on=owner; write findings in the RT note. If one-tap already exists, close F3 with the gap list only.
- [ ] Test `rejects_expired_or_reused_token` and `records_option_as_owner_comment`; run, see fail.
- [ ] Implement signed single-use token (HMAC with existing hub secret, ttl default 24 h), route and phone-sized page (options as large buttons).
- [ ] Attach link to the existing alert message; run tests; commit.

### Task 2: F1 line-level diff notes
**Files:** Create migrations/NNNN_diff_notes.sql, Create src/services/diffNotes.ts, Create src/routes/diffNotes.ts, Create web/src/pages/detail/DiffNotes.tsx, Modify web/src/pages/detail/DetailTabs.tsx, Tests test/services/diffNotes.test.ts, web/src/pages/detail/DiffNotes.test.tsx
**Interfaces:** Produces `addNote(input:{requestId,deliveryId,file,line,side,body,author}): Promise<DiffNote>`, `composeReworkBrief(requestId:number): Promise<string>`, `POST /api/requests/:id/diff-notes`, `POST /api/requests/:id/diff-notes/send`.
- [ ] Migration with unique number and lock_timeout; table per spec; index (request_id, delivery_id).
- [ ] Test `composeReworkBrief_groups_by_file_and_skips_resolved` and `note_on_removed_line_is_outdated`; fail first.
- [ ] Implement service and routes (parameterized SQL, transaction for send: comment + status in_progress + resolve marks).
- [ ] UI: plain HTML diff table, "+" per changed line, notes list, "Send notes" button; flag `orca_f1_enabled` hides it when off.
- [ ] Run scoped tests; commit; batch into the next deploy.

### Task 3: F2 element evidence
**Files:** Create src/services/elementEvidence.ts (+ redaction reuse from src/evidenceItems.ts), Create web/public/pick-element.js, Modify src/evidenceItems.ts (kind `element`), Modify web/src/pages/detail/EvidenceCard.tsx, Tests test/services/elementEvidence.test.ts
**Interfaces:** Produces `storeElementEvidence(requestId:number, capture:ElementCapture): Promise<EvidenceItem>` with `ElementCapture={selector:string,html:string,style:Record<string,string>,box:{x,y,w,h},pngBase64:string}`.
- [ ] Test `redacts_emails_phones_and_secret_patterns_from_html` and `truncates_html_to_8kb`; fail first.
- [ ] Implement redaction + storage as evidence item kind `element`; accept PNG up to 300 KB.
- [ ] pick-element.js: click-to-select overlay, builds capture, posts with the viewer's RT session; only runs on hosts listed in the project's `ui_hosts` setting.
- [ ] Render the item in EvidenceCard (selector, style table, cropped image); expose through get_request.
- [ ] Scoped tests; commit.

### Task 4: F5 usage and limits panel
**Files:** Modify web/src/pages/Costs.tsx, Create web/src/pages/costs/AccountBars.tsx, Modify src/services/claudeAccounts.ts (read model only), Test web/src/pages/costs/AccountBars.test.tsx
- [ ] Test `shows_5h_7d_bars_reset_time_and_projection` with fixture data; fail first.
- [ ] Implement read-only panel from existing account/limit data and usageEstimate.ts projection; colour levels match the statusline (50/80).
- [ ] Commit.

### Task 5: F6 per-agent port and scratch DB
**Files:** Modify agent/worker_launch.py (env), Modify agent/cleanup.py, Create agent/isolation.py, Test agent/test_isolation.py
**Interfaces:** Produces `allocate(request_id:int) -> {"port_base":int,"db_name":str}` and `release(request_id:int) -> None`.
- [ ] Test `allocations_do_not_overlap`, `release_reclaims_after_crash`; fail first.
- [ ] Implement a lock-file allocator (blocks of 10 ports from a configured base), export as env in the launcher, call release from cleanup.
- [ ] Run python tests; commit.

### Task 6: F4 compare mode (opt-in, last)
**Files:** Create src/services/compareRun.ts, Modify agent/rt_watcher.py (variant dispatch), Modify docs/model-value-ledger.md (row writer), Tests test/services/compareRun.test.ts, agent/test_compare.py
**Interfaces:** Produces `pickWinner(results: VariantResult[]): VariantResult` where `VariantResult={variant:string,testsGreen:boolean,diffLines:number,costUsd:number,seconds:number}`.
- [ ] Test `pickWinner_prefers_green_then_smaller_diff_then_cheaper` and `failed_variant_does_not_block`; fail first.
- [ ] Implement ranking, worktree-per-variant dispatch (max 3, cap one compare per day via setting), ledger row.
- [ ] Commit; keep flag off until the owner or hub AI enables it for a chosen request.

### Task 7: Rollout and measurement
- [ ] Batch deploys by feature through the repo gate; turn each flag on only after canary is healthy.
- [ ] Two weeks after each flag: re-run get_performance/autonomy_metrics, append a row to docs/outcome-baseline.md, compare to the spec targets, keep or remove the feature.
- [ ] After each feature: docs + handover_project (summary, hub admin MCP https + hub key, tools r/w/forbidden, runbook).
