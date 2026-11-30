# Performance and UX measurement

RT-0318 (Wave 1, M1–M3).

## Bundle budget (`pnpm budget`, part of `pnpm deploy`)

`scripts/budget.mjs` gzips what `web/dist/index.html` loads before the first paint, plus every lazy chunk. If anything
is over budget the deploy stops. To get back under, split the code; only raise a budget with a reason in the commit.

| Part | Budget (gzip) | 2026-11-20 |
|---|---|---|
| Initial JS (entry + modulepreloads) | 210 kB | 186.9 kB |
| Initial CSS | 30 kB | 19.4 kB |
| Any lazy chunk | 160 kB | 133.8 kB (RichEditor) |

Wave 2 work: lazy-load routes so the entry drops well below the budget, then lower the budget.

## UX ratchet (`pnpm ux:audit`)

`scripts/ux_audit.py` shoots 7 pages through the inspection console's `page_screenshot`. Each shot runs axe-core
(WCAG 2.2 AA plus best practice) and reads LCP, CLS, FCP, TTFB and bytes inside the page. Each page is shot three times
(`--runs`) and the loading figures are the median; accessibility counts come from the worst shot. Results are compared
with `docs/ux-baseline.json`. The audit fails when a page gets worse on any of these:

- more critical or serious accessibility findings;
- LCP or FCP above max(base × 1.3, base + 300 ms), never stricter than the 2.5 s LCP target;
- CLS above base + 0.03;
- script kB above base × 1.05.

Use `--update` to write a new baseline after an improvement.

The hosted browser is noisy: the first baseline (one shot per page, 2026-11-20 04:06 UTC) read FCP 0.4–0.6 s, and an
hour later the same build read 1.3–2.2 s on every page, which failed the audit on all seven pages with no change in the
web code. The baseline was retaken as a median of three shots the same day. Lab figures from that baseline, for wave 2:

| Page | LCP | FCP | CLS | Serious a11y |
|---|---|---|---|---|
| list, owner, desktop | 1.38 s | 1.38 s | 0.134 | 1 (color-contrast) |
| list, owner, mobile | 2.88 s | 1.30 s | 0.001 | 0 |
| request, owner, desktop | 2.68 s | 1.40 s | 0 | 1 (color-contrast) |
| request, partner, mobile | 2.85 s | 1.54 s | 0 | 1 |
| form, partner, desktop | 1.83 s | 1.83 s | 0 | 0 |
| form, partner, mobile | 1.68 s | 1.61 s | 0 | 0 |
| library, partner, desktop | 3.24 s | 1.75 s | 0 | 0 |

Four pages are above the 2.5 s LCP target and the owner list is above the 0.1 CLS target in this lab; lazy routes
(wave 2) are the first lever.

## Load test (`pnpm load:smoke`)

`load/hub-smoke.js` runs k6 in Docker (the image is removed after the run). It sends 20 iterations/s for 60 s, each
iteration requesting the SPA shell, `/healthz` and `/api/me` (unauthenticated, 401). The test makes no writes.
Set `RT_COOKIE` to also load the signed-in list.

Run on 2026-11-20 from the iMac (Vietnam) against rt.hubsite.example:

| Metric | Value |
|---|---|
| Requests | 3,603 (59 req/s) |
| Failed | 0 % |
| p50 / p95 / p99, all | 65 / 321 / 650 ms |
| p95 static shell | 334 ms (threshold 400) |
| p95 Worker | 314 ms (threshold 600) |
| Max | 1.63 s |

All thresholds passed. The p95 is mostly network distance from the iMac to the edge. Server time is not the bottleneck
at this rate.

## Browser journeys (`pnpm e2e`)

Playwright (`playwright.config.ts`, specs in `e2e/`) runs the four main journeys against the real Worker and SPA on a
local `wrangler dev` with a throw-away D1 (`e2e/serve.mjs` applies every migration and seeds two test accounts with live
sessions; nothing leaves the machine, no AI or e-mail is called):

1. a partner files a request with the wizard and finds it in the list;
2. the owner approves a submitted request;
3. the owner asks for more information and the partner answers from the timeline, sending it back for review;
4. the agent starts and delivers over MCP, and the partner accepts the delivery.

Run on 2026-11-20 in a cloud session (Linux, Chromium 1.63): 4 / 4 passed, twice, about 30 s including the server
start. `pnpm e2e` builds the web first; `npx playwright test` reuses the last build. The specs are not part of `pnpm
test` (vitest excludes `e2e/`).

## Pre-release performance gate (RT-1172)

`perf/budgets.json` holds one budget per project (13): `p95_ms`, `bundle_gz_kb`, `slow_query_ms`; `null` = not applicable
(libraries and config repos). `scripts/perf-gate.mjs` compares a measurement with it and exits 1 on a breach; a budgeted
metric with no measurement also blocks. It runs locally (no GitHub Actions): `pnpm perf:install-hook` installs
`scripts/hooks/pre-push`, which builds the web app and gates this repo; other repos run
`node scripts/perf-gate.mjs --project <id> --measure <file.json>`. With `--file-rt` and `RT_INGEST_TOKEN` a breach files one RT per
(project, version) through `/api/ingest/perf-breach`. `--check-config` validates all 13 entries; `--simulate-breach <id>` feeds 150%
of the budget and must exit 1. Raising a budget needs a reason in the commit message.
