# Orca-inspired improvements — design

Date: 2026-11-28 · Status: approved by owner to write, implement in a later session · Source: stablyai/orca (MIT, parallel-agent ADE; findings from web search, Orca itself not installed or tried)

## Intent and why
Orca is a one-person, at-the-desk cockpit for parallel agents. RT is an unattended hub (request → approve → deliver → accept, cost and quality measured). We keep RT's model and borrow only what shortens a measured loop: rework (10.2%), "missing evidence" bounces (46% in the last 20 h, n=61), owner waits (334 in W48), AI cost (~350 USD/day).

## Goals / non-goals / anti-goals
- Goals: five features below, each tied to one RT metric, each shippable alone behind a runtime setting with default and expiry (config-not-hardcode).
- Non-goals: terminal/IDE UI, SSH worktrees (RT already has MULTI_MACHINE), running N agents on every request.
- Anti-goals: higher AI cost without a measured win; real customer data in screenshots or captured DOM; any feature that needs the owner at the iMac.

## Features (priority order)
| # | Feature (Orca origin) | RT metric it moves | Size |
|---|---|---|---|
| F1 | Line-level review notes on a delivered diff, sent back to the agent as one rework brief (Orca: annotate AI diff) | rework rate, first pass | M |
| F2 | Pick-an-element evidence: owner/partner clicks a UI element on the running product; selector, computed CSS and a cropped shot attach to the request (Orca: Design Mode) | "missing evidence" bounce, UI before/after | M |
| F3 | One-tap owner answers: push notice + answer page for `set_waiting` options, usable on a phone (Orca: mobile companion) | owner wait time (334/week) | S–M, verify what exists first |
| F4 | Compare mode: same brief on 2–3 agents/models in separate worktrees, pick the best (Orca: one prompt, N agents) | cost per completed task, model-value ledger | M, opt-in only |
| F5 | Usage and limits panel: per-account 5h/7d, reset times, projected spend (Orca: account switcher + usage) | cost, stop gates | S |
| F6 | Per-agent isolation of port and scratch DB so parallel worktrees never collide (Better Stack's caveat on Orca) | rework from flaky parallel runs | S |

## Approaches considered
1. Embed an Orca fork into RT — rejected: different product shape, Electron, desk-bound.
2. Re-implement only the five loop-shortening ideas inside RT's existing hub, web and agent code — **chosen**: reuses auth, requests, evidence_items, Discord/owner alerts, claudeAccounts.
3. Do nothing and watch Orca — rejected: F1/F2/F3 have measurable upside now.

## Constraints
- RT rules: files ≤800 lines, ports not leaking driver types, parameterized SQL, migrations with unique number and lock_timeout, no secrets in git, tests mirror src tree, deploy through the repo gate (golden, migration gate, canary); hub AI approves, no owner.
- Law/PII: captured DOM, CSS and screenshots must be redacted for guest data before storage; follow get_standards output and docs/PRIVACY.md.
- Each feature behind setting `orca_f<N>_enabled` (default off, expiry set) and merged in its own 30–45 min slices.

## Per-feature design
**F1 line notes.** Data: table `diff_notes(id, request_id, delivery_id, file, line, side, body, author, resolved_at)`. UI: in DeliverDialog/detail evidence, a diff view with a gutter "+" per changed line (reuse EvidenceCard styles). Action "Send notes" composes one rework brief (grouped by file) and moves the request back to in_progress with the brief as the comment, so existing watcher flow applies. Notes resolve when the next delivery touches the line or the owner clicks resolve.
**F2 element evidence.** A small script served by RT (bookmarklet and injected only on hosts the project registers) lets the viewer click an element. It captures: CSS selector, outerHTML (truncated, text nodes of inputs removed), computed style subset, bounding box and a cropped PNG. Server stores them as an `evidence_items` entry of a new kind `element`; redaction pass strips emails, phones and anything matching secret patterns. Agents read it through get_request.
**F3 one-tap answers.** First audit what already exists (OWNER_ALERTS.md, Discord alerts, Device.tsx). Gap to close: a signed short link per pending `set_waiting` question that opens a phone-sized page with the 2–4 options and answers in one tap, recorded as the owner's answer comment; link expires and is single-use.
**F4 compare mode.** Opt-in per request (`compare: [model/effort,...]`, max 3, risk floor requests only when owner or hub AI asks). Dispatcher creates one worktree per variant from the same brief, collects each report and test result, and presents a table (tests, diff size, cost, time). Hub AI picks the winner by the rubric (tests green, smallest diff, lowest cost); losers are discarded; result row goes to docs/model-value-ledger.md. Hard cap: one compare per day until the ledger shows a win.
**F5 usage panel.** Extend the Costs page with per-account 5h/7d bars from claudeAccounts and rate-limits data already pushed by agent/claude_limits_push.py; show reset time and a projection from usageEstimate.ts. Read-only.
**F6 isolation.** Agent launcher assigns each worktree a port block and a scratch DB name (`rt_<request>_<n>`), exported as env vars, and tears them down on cleanup (agent/cleanup.py).

## Success measures (re-measure with RT-1534 method, 2 weeks after each flag turns on)
F1: rework rate < 8%. F2: "missing evidence" bounce < 25%. F3: median owner wait −30%. F4: ≥1 documented win in the ledger or the feature is removed. F5/F6: zero limit-stop surprises, zero port/DB collision incidents.

## Left to the builder
Exact table/column names, diff rendering library (prefer none; plain HTML table), and the i18n strings.
