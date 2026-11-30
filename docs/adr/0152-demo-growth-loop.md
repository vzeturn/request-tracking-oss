# 0152. Demo growth loop: weekly crawl, rubric-100 score, industry leaders, bounded auto-filed upgrades (RT-1407)

Date: 2026-11-27. Status: accepted.

## Context
The owner wants each product demo (PadOrder demo-pos, SEA-PMS demo, Check-In cdemo) to get better every week without anyone
asking: look at the demo like a user, score it against a fixed rubric and against the industry leaders, and turn the weakest
part into approved work for the AI. The loop must never touch real customer data, never spend without a cap, and stop at once
when the owner says so. It is built in six slices (CHANGELOG "RT-1407 lát 1..6").

## Decision
1. **Crawl (slice 1).** `project_demos` registers each demo: URL, domain, privacy mode, login steps that name only kit keys of
   TEST accounts, the write paths allowed during login, routes; always read-only. `scripts/demo-crawl/run.mjs` (Playwright on the
   iMac, LaunchAgent Monday 09:30 GMT+7) blocks every non-GET request except the login path, keeps WebSockets off the server,
   masks tables, inputs and data cells (PMS also erases text outside the UI frame) before a screenshot, and never shoots an error
   page. Per route x viewport it records LCP/CLS/INP, axe counts, console errors, design-token use and UX signals
   (`demo_crawl_pages`, pictures in R2 `demo-crawls/<project>/<week>/`).
2. **Score (slice 2).** Cron `demo_score` scores a week once its crawl has been quiet for `score_after_minutes`: design system 25,
   UX flows 20, function against the industry checklist 25, accessibility 15, performance 15 (Core Web Vitals p75). A week with no
   page loaded is unmeasured (NULL), not 0. One cheap model call may confirm checklist features the rules missed, quoting crawled
   UI labels only, inside `model_weekly_usd` per week. Stored in `project_scorecards` (kind `demo`, one row per project per week).
3. **Industry leaders (slice 3).** `src/platform/industryBenchmarks.ts` names 3-5 leaders per domain with the source page checked,
   the checklist features each one has, and a review date; `benchmark_review_days` flags stale entries in the weekly self-review.
4. **AI growth (slice 4).** `get_ai_growth` per Vietnam ISO week: finished, finished by AI, first-pass acceptance, AI cost per
   request, recurring bugs (title similar to a bug closed in `recurring_days`), escaped defects. Definitions and SQL in docs/METRICS.md.
5. **Auto-filed upgrades (slice 5).** Cron `demo_file` files, for a demo under `file_below`, one approved roadmap request for the
   weakest dimension under `weak_share` (UI/UX before function), with up to 4 masked crawl pictures, the notes, the fix and the
   leaders with sources. No model call.
6. **Trend view (slice 6).** Console Metrics > "Demo growth" (owner only, `GET /metrics/growth`): per project the latest score,
   change, weakest part, a single-series weekly bar chart with the filing threshold, a weekly table (the text view) with dimension
   points and links to the filed requests, the leaders; then the AI-growth weekly table and the current bounds.

## Bounds (all in the `demo_growth` setting, defaults in demoGrowthConfig.ts; an unreadable value pauses the loop)
| Knob | Default | Range |
|---|---|---|
| paused / crawl_paused / scoring_paused / filing_paused | false | switches; the autonomy pause also stops scoring and filing |
| rts_per_project_week | 1 | 0-1 |
| max_open (hub-wide open "Nâng cấp demo" requests) | 8 | 0-8 |
| file_below | 85 | 50-100 |
| weak_share | 0.75 | 0.5-0.95 |
| model_weekly_usd | 0.3 | 0-5 |
| benchmark_review_days, score_after_minutes, recurring_days, recurring_similarity | 90, 30, 90, 0.6 | see RANGES |

No duplicate: a project with an open "Nâng cấp demo" request, a week already filed, or an open request with a similar title files nothing.

## Consequences
- The owner sees the trend and the requests it produced in one place and can stop any part with one setting, no deploy.
- PMS scores only when its demo agent is online; an offline demo is "unmeasured", never a low score that files work.
- A crawl that sees only entry pages cannot prove a feature is missing. The Check-In demo has no test booking, so the crawl
  stops at the booking search and the first week scored ID/passport capture (OCR), the registration card and the e-signature
  as missing although the product has them behind the booking lookup (RT-1421; online payment it really lacks). A registry entry now sets `reaches_flows: false` in that case: the function dimension is left out of
  the score and no function upgrade is filed until the crawl reaches the flows (a test booking or a signed-in route).
- A crawl that stopped half-way (the hub stopped answering during a slow upload, the runner was killed) is never scored: the
  scorer takes the latest run that recorded every registry route, or stopped at a failed sign-in (unmeasured), so a partial
  run cannot replace a whole week's score. The runner sends a hub call that got no answer again (3 tries, 30 s then 60 s);
  recording a page is an upsert on run, route and viewport, so a resend adds no duplicate.
- Leaders' pages change; the review date keeps the references honest, and a stale entry shows up in the weekly self-review.
- Crawl pictures are masked and come from TEST accounts only; the filed request copies them, so they follow the request's retention.
