# Acceptance evidence gaps and the self-serve capability for each (RT-1442)

Why delivered requests wait for acceptance, grouped by blocker class, and what an agent can do on its own for each class.
Snapshot taken 2026-11-28 from the hub: 26 requests (delivered, or in progress with a partner check) were read with
`get_request`; 25 have unmet `accept_review` rows (status not `met`), 1 (RT-1421) has no review at all.
Re-run it any time: `pnpm evidence:gap` (see "Tool" below). Synthetic data only; the tool never prints secrets.

## Blocker classes

A row can match several classes; the audit counts it under the first match (order below) and shows the others in `--json`.
Row counts are unmet rows in the snapshot.

| Class | Rows | Requests in the snapshot | Why acceptance lacks evidence |
|---|---|---|---|
| `test_log` | 17 | RT-1281, 1282, 1345, 1369, 1382, 1383, 1384, 1400, 1413 | Tests exist but the log, PR or gate output was described, not attached. |
| `rollout_pending` | 15 | RT-1345, 1365, 1369, 1382, 1384, 1390, 1400, 1405, 1413, 1435 | The fix is merged but the agent / procs have not reached the store yet, so nothing live can show it. |
| `ui_screens` | 11 | RT-1306, 1317, 1405, 1424, 1434 | The UI was never driven; the request says "no hands-on production UI run". |
| `owner_legal` | 10 | RT-0744, 1275, 1281, 1282 | DPA, filing or store-console step only the owner can do. |
| `real_site` | 9 | RT-1317, 1344, 1345, 1381, 1413 | Needs a physical device or a real hotel (iPad regcard, POS Win, store printer). |
| `reread_live` | 7 | RT-1281, 1381, 1382, 1383, 1384, 1390 | A read (coverage matrix, read-back of a flag) must be repeated after the change. |
| `sample_data` | 6 | RT-1226, 1317, 1344, 1400, 1409, 1421 | No booking, folio, extra bed or signed bill exists on the demo (RT-1409 booker mask on VIC-SGN; RT-1421 `reaches_flows=false`). |
| `dependent_rt` | 3 | RT-1347 (needs RT-1342), RT-1365 (needs RT-1345), RT-1409 (needs RT-1400) | Acceptance says "RT-x continues unblocked"; RT-x has not been re-run. |
| `partner_confirm` | 0 | none | A statement only the partner can make (kept as a class, matched after the others). |

## Re-reading committed evidence (RT-1458, ADR 0155)

For `reread_live` lines about a coverage matrix, the AI check calls `read_repo_evidence {path}` (read only, project of the
request, default branch, allowlisted paths such as `docs/*coverage*.json`, `reports/*gaps*.md`, `scripts/schema/*`). Every read is
an `inspect_reads` row (`tool = accept_read_repo_evidence`, `actor = accept`). Deliverers: commit the matrix/gaps output at such a
path, or attach the command log as redacted text (read by `read_attachment`).

## Repository history and the shared GitHub token (RT-1498, RT-1499, RT-1503)

- `read_repo_changes {kind: pulls | pull | commits | deployments | releases, number?, path?, limit?}` lets the AI check verify
  "PR #x merged", "commit y on master" on the request's own repository (read only, redacted, same hourly quota and
  `inspect_reads` log as `read_repo_evidence`, 3 calls per check). There is no CI to read: projects run checks by hand.
- The hub's repository reads (`repoFile`, `repoChanges`, the GitHub knowledge cron, the security scan) take `GH_TOKEN` from the
  keyring kit merged with its shared layers (`_shared`, RT-1304). Before this the token moved to `_shared` answered `NO_TOKEN`.

## Calling one project read tool (RT-1485, ADR 0157)

For `reread_live` lines that name a project's read tool (for example "host pda.coralhotel.example resolves to coral-nha-trang via
`tenant_domains`") or `get_project_ops`, the AI check gets `read_project_tool {project?, tool, arguments?}`. It is offered only when
the criteria (else the description and expected behaviour) name a declared read tool of a handed-over project of the same
organisation, or `get_project_ops`. The call goes through that project's ops channel (`HubConsole`, same binding/Access/kit masking
as the ops agent) and only for a tool in the handover's `read_tools`: write, blocked and AI-blocked tools are refused before the
console is reached, full access never widens the list. `get_project_ops` is answered by the hub from the handover (tool lists,
version, `updated_at`; never the key, the console URL or the runbook). Answers are masked (key, kit values, key-shaped strings,
e-mail, phone, personal fields such as `guest_name`), cut to 6000 characters and framed as untrusted data. Limits: 3 calls per
check, 60 per hour. Every attempt is an `inspect_reads` row (`tool = accept_read_project_tool`, `actor = accept`,
`attachment_id = project:tool`). Deliverers: write the tool name, project and arguments in the criterion; to make a tool callable,
list it in `read_tools` with `handover_project`.

Shared platform (RT-1501): projects of organisation `general` (dev-library: the dl-agent every partner runs) answer
`list_releases` and `release_gate` to a check of any organisation, when their handover declares them. Only these two
(release metadata, no tenant rows); every other `general` tool stays same-organisation. A criterion about a rollout
(canary, stable, release, phát hành) gets them offered.

## Capability per class

"Exists" = usable today. "Built here" = added by this PR. "Planned" = the RT-1442 main slice, not in this PR.

| Class | Self-serve capability | Exists | Built here | Planned / gap |
|---|---|---|---|---|
| `test_log` | Attach test, PR and gate output at deliver instead of describing it. | the evidence inspection tools (`test_results`, `delivery_checks`, `role_screenshot` in `src/mcp/inspectEvidence.ts`) read Playwright reports and test logs; deliver gates (RT-1352..1354, 1418) refuse empty evidence. | The audit lists which requests lack it. | RT-1440 `autoEvidence` (PR, deploy, canary, test, work log, AI check; ADR 0154) gathers it and accepts on complete evidence; do not duplicate it. |
| `rollout_pending` | Poll the read channel for the new version, then re-check; schedule the resume. | `agent_install_state`, `runtime_status`, `deploy_log`, `post_release_status`, `set_waiting scheduled`; dl-agent manifest + canary (memory: dl-agent). | The audit names the requests blocked on a rollout so one sweep can poll them together. | A hub cron that re-checks the version and wakes the request (reuse `wake_decisions`). |
| `ui_screens` | Playwright journey on the SR demo with screenshots, trace and a pass/fail summary, uploaded to the request. | Demo registry + weekly crawl (`scripts/demo-crawl`, PDA demo logs in by PIN, PMS demo by virtual clerk + TOTP); hub `e2e/` Playwright harness; `upload_link`. | The audit lists which requests need a journey. | PDA journeys (room charge, bill signing, print) and Check-In guest flow: RT-1442 main slice. |
| `owner_legal` | None self-serve. Put the exact question and 2-4 options on the request. | `set_waiting owner` with options; `report_findings`; dossiers the AI can draft. | Class is separated so it never inflates the "agent can fix" count. | Nothing to build. |
| `real_site` | Reproduce on the demo with the nearest synthetic fixture; state what the real site must still confirm; ask the partner one tap. | PDA demo tenant (spa template, synthetic), `acme-checkin` MCP (`hotel_bookings`, `tenant_diagnose`), `spa-ops` MCP. | Class is separated. | Demo substitutes need the fixtures in the next row. |
| `reread_live` | Re-run the read tool and attach the output. | `sync_commands`, `tenant_data`, `booking_evidence`, `pms_audit`, coverage matrix, Check-In `system_health`. | The audit lists the rows and the tool names to re-run. | Auto-attach tool output as an evidence item: a new key in the RT-1440 `auto_evidence` snapshot (`src/services/autoEvidence.ts`). |
| `sample_data` | Idempotent synthetic fixtures on the SR demo (booking, folio with extra bed, signed bill), reset on demand. | PDA demo tenant seed (migration 0137 registry); PMS demo reads a redacted hotel copy. | The audit lists the rows that need a fixture. | Seed + reset commands for PDA Order and Check-In demo; the Check-In demo has no test booking so its crawl never reaches ID capture, regcard or signature. Membership/VIC-SGN fixtures need a synthetic extra-bed booking in the test agent DB (CT databases), never the real hotel. |
| `dependent_rt` | Re-run the dependency with the same tool and attach the result. | `get_request` shows the dependency code. | `dependent_rt` rows print `re-run first: RT-x`. | Auto-link: a verdict row that names RT-x is met when RT-x's latest check passes. |
| `partner_confirm` | One yes/no question with options. | `set_waiting partner` with `options`. | Class is separated. | Nothing to build. |

## Tool

```
pnpm evidence:gap                       # reads the hub over MCP: RT_MCP_URL, RT_MCP_TOKEN (CF_ACCESS_CLIENT_ID/SECRET if set)
pnpm evidence:gap -- --project pad-order
pnpm evidence:gap -- --json             # { requests, by_class: { class: [ { code, project, row_status, provider, criterion, classes, depends_on } ] } }
pnpm evidence:gap -- --input details.json   # offline: an array of get_request results
```

Read-only: it calls only `list_requests` and `get_request`. It takes delivered requests and in-progress ones with a partner check;
a delivered request with no AI review becomes one gap built from its verification text. Rows the owner or sender marked
`met` or dismissed are skipped. The rules are plain regular expressions in `scripts/evidenceGapCore.mjs` (`classifyRow`);
an `unclassified` row means a rule is missing, so add one with a test in `test/evidenceGap.test.ts`.

## Reading the snapshot

- Only `owner_legal` (10 of 78 rows) is out of reach for an agent. About two thirds of the rows are `test_log`, `rollout_pending`,
  `ui_screens`, `reread_live` and `dependent_rt`: evidence the system can collect with no human step.
- `sample_data` and `ui_screens` together decide whether the demo can stand in for a real site; that is the RT-1442 main slice
  (seed + e2e + evidence bundle). The classifier is the checklist for it: a journey is done when no row of its request stays in these classes.
- The regular expressions are Vietnamese-first and tuned on this snapshot; check `unclassified` after each new batch.

## Owner waiver, sweep and blocker report (RT-1473, ADR 0156)

- `list_acceptance_blockers` shows each delivered request with what it still waits for and whether an owner waiver may cover it.
- `waive_acceptance_line {id, line | partner_check, reason, basis_comment_id?}` records the owner's acceptance of a line with no evidence. Ground required: you are the owner, `ai_owner_mode_until` is running, or an owner comment (after the delivery) says it accepts. Law, money, customer data and `owner_hold` are never waived.
- Cron `acceptance_sweep` accepts deliveries whose lines are all met or waived and logs the exact missing items for the rest. Switch: setting `acceptance_sweep` = `off`; round size: `acceptance_sweep_limit`.
- Self-accept (RT-1521, ADR 0161): for a blocked delivery the sweep posts the hub's gathered evidence and re-runs the AI check once, then (owner mode running) waives team evidence gaps that are not law/money/customer data or on site and accepts; otherwise the request stays delivered with a one-tap owner question (`waiting_on = owner`, options: accept with current evidence / reopen / look myself) listing exactly the lines that need a person. Never on `owner_hold`. Switch: setting `self_accept` = `off`.
- `read_repo_evidence` also opens committed test logs and e2e bundles (`test-results/`, `e2e/`, `reports/`, `artifacts/`, `evidence/`, `docs/`; names such as test-report, junit, e2e-results).

## Browser runs of stored UI checks and the owner blocker page (RT-1473, ADR 0159)

- `run_acceptance_checks {id, target?: "stored" | "demo"}` now runs `playwright` checks in the Worker browser: read-only (writes aborted), project hosts only (or the registered demo with `target: "demo"`), no sign-in (a sign-in wall answers `stored_not_run`), no sensitive fills, at most 3 browser runs per call and 20 steps per check. Never at deliver.
- The acceptance sweep runs them too but keeps a browser result younger than 6 hours.
- Owner page `/acceptance` (`GET /api/acceptance-blockers`): every delivered request with what it still waits for and whether an owner waiver may cover it; requests with nothing left are listed as ready for the next sweep.
