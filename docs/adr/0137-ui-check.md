# ADR 0137: UI check that replaces a human eye

- Status: accepted (2026-11-24, RT-1050 slice E). Serves partner_check group 6 (UI/design review) of ADR 0124.

## Context

A UI change is accepted today by a person looking at it. The Worker cannot run a browser, so the hub cannot look itself.
A cloud session can: Playwright is preinstalled there. What was missing is a repeatable capture, a stored reference, a
judgement that is not "it looks fine to me", and one verdict the deliver gate can read.

## Decision

- **Runner** `scripts/ui-check/run.mjs` (Node, Playwright `chromium.launch()`, axe-core from devDependencies): opens the
  page at mobile 390x844, tablet 820x1180 and desktop 1440x900, each in light and dark (`prefers-color-scheme`), takes a
  PNG, runs axe, reads LCP, CLS (largest session window) and an INP-like latency (two Tab presses: Event Timing plus a
  key-to-next-frame fallback; nothing that can change data), diffs the PNG against the hub's baseline, then posts one
  `record_ui_check`. Cloudflare Access service-token env var names come from `--access-id-env` / `--access-secret-env`; the
  token is sent to the page's own origin and the hub only, and never printed. Hub: `RT_MCP_URL` + `RT_MCP_TOKEN` (the pass).
  Exit code: 0 pass, 1 fail, 2 incomplete, 3 runner error.
- **Pure rules** `src/services/uiCheck.ts` (no imports; the runner loads this same file): pixel diff on decoded RGBA
  (a pixel differs when a channel moves by MORE than the colour threshold; different sizes = ratio 1; a ratio equal to the
  limit passes), rubric schema and weighted score (a criterion that is missing or outside 0-10 counts 0 and fails the
  rubric; per-criterion floors), axe summary ranked by impact (an allowlist: only serious and critical block; an unknown
  impact reads as moderate), Web Vitals ratings (LCP 2500/4000 ms, CLS 0.1/0.25, INP 200/500 ms; at the good bound is good,
  above the poor bound is poor), and the verdict combiner.
- **Verdict** per shot, then worst across the run: `fail` when (pixel ratio over the limit AND vision below its pass
  score), or any serious/critical axe violation, or any poor vital. `pass` only when all four parts ran and none failed
  (a pixel change vision judges fine passes with a reason to update the baseline). Everything else is `incomplete`: a part
  that did not run (no baseline, no AI key, axe or vitals missing), or vision below the pass score without a pixel
  regression (a person looks). A run with fewer than the 6 viewport x scheme shots is never a pass. `not_run` is never read
  as a pass.
- **AI vision** `src/ai/uiVision.ts`: `VisionFn` (image + rubric in, scores out) built on the hub's Anthropic client
  (background lane, strong tier), injectable in tests. The screenshot is treated as data. Cost is recorded under usage
  kind `assist` (so the assist day cap and hub budget apply, no new usage kind) and on the run row. No key, over budget,
  error or unreadable answer: outcome `ok:false`, the vision part is `not_run`.
- **Trust**: the hub recomputes each PNG's sha256 and size, and takes only measurements from the runner, never its verdict.
  A runner pixel ratio counts only when it names the sha of the baseline the hub still holds; a PNG byte-identical to the
  baseline is ratio 0 without trusting anyone. The runner's own diff arithmetic is the one unverified number.
- **Storage** migration `0124_ui_checks.sql`: `ui_check_runs` (verdict, parts, per-shot report JSON, vision cost; the URL is
  stored as origin + path only) and `ui_baselines` keyed project + page + viewport + scheme with the R2 key and sha256.
  Screenshots live in R2 (`FILES`): baselines under `ui-baselines/...`, run shots under `ui-checks/...`; a failed insert
  deletes the images it just wrote.
- **Baselines change only on an explicit call.** The runner replaces them only with `--update-baseline --reason ...`, and
  only after the run is recorded, so the verdict is judged against the old baseline. The hub side is `set_ui_baseline`
  (reason required, 5-300 characters, stored with the row).
- **MCP tools** `src/mcp/uiCheckTools.ts`: `record_ui_check`, `list_ui_checks {project|id}`, `get_ui_baseline`,
  `set_ui_baseline`. Writes need an owner or agent actor (partners and viewers are refused). `record_ui_check` is open to
  the cloud pass (the runner posts with it); `set_ui_baseline` is in the cloud DENIED list, so `--update-baseline` needs
  owner or iMac credentials.

## Consequences and risks

- A cloud session that implements a UI change must not also reset the baseline it is judged against, so `set_ui_baseline`
  is in DENIED in `src/mcp/cloud.ts`: only the owner or the iMac set baselines (the runner's `--update-baseline` then needs
  their credentials, not the cloud pass). Every baseline carries its reason and actor.
- Vision scores are advice from a model; the rubric and pass score are the owner's lever, not proof of correctness.
- INP-like latency from two key presses is not field INP; LCP and CLS are lab values from one load.
- Not in this slice: wiring the verdict into the deliver gate (slice C reads it later), a diff image, full-page baselines
  by default (`--full-page` exists), multi-page crawls (one `name` = one page).
