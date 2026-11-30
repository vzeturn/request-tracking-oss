# RT-1530: faster RT Hub release pipeline (design)

Date: 2026-11-28. Status: approved by owner 2026-11-28. Assessment: https://claude.ai/artifact/WoQvzEnbxLotKzapSk7ut6

## Intent and why
Owner wants small updates to RT Hub live quickly ("deploy 9 phút là quá lâu"), accepting a little cost if reasonable. Measured: a full deploy is about 25 min, about 20 min of it canary (5 min pinned at 10% + a fixed 15 min after promote to 100%). Build/audit/SBOM total about 3 s; tests 100-138 s. RT-1528 also lost 4 reruns to gates that stop the run and need a manual command.

## Goals
- Routine change (docs, UI copy, flags-off): merge to verified live in 4 min or less.
- Risky change (migration, auth, money, routing): 10 min or less, same safety as today.
- No gate removed; each gate is made automatic, parallel, or proportional to risk.

## Non-goals
- No change to SLO thresholds (p95 3000 ms, warmup 1, min samples 20/3) or to rollback behavior.
- No auto-deploy on merge (owner rule 2026-11-25).
- No removal of golden, migration, test, audit gates.
- Process/cost items (evidence-first delivery RT-1531, soak RT-1532, AI cost RT-1533) are separate requests.

## Anti-goals
A fast deploy that ships a bad version, or a risk classifier that silently marks a risky change as light.

## Approaches considered (canary, the biggest lever)
1. Risk-based (chosen by owner 2026-11-28): light 90 s at 10% + 3 min after promote; risky keep 5 min + 15 min. Trade-off: needs a classifier; unknown paths must default to risky.
2. Uniform cut (2 min + 3 min): simple, but weakens checks on risky changes.
3. Keep as is, optimize only tests/gates: safe, saves about 3 min of about 25.
Other levers have one sensible way: automate golden/migration gates, run tests/typecheck/audit/build in parallel, skip the full test run when the input hash matches the last passing run.

## Design
1. Risk classifier (pure function, tested): input = changed paths between the last deployed commit and HEAD. Light only if every path is in an allowlist (docs/, *.md, web copy strings, test-only, CHANGELOG, eval fixtures). Any path under migrations/, src/auth*, src/**/money|billing|payment*, routing/dispatch/model-router code, scripts/deploy*|canary*|bluegreen*, wrangler config, package.json deps, or an unknown path => risky. A flag `--risk=risky|light` can force risky, never force light without the allowlist agreeing.
2. Canary timing from the class: light = gradual 90 s, post-promote 3 min, stop early once 20 samples are in and healthy; risky = today's values (5 min, 15 min).
3. Gates auto-run: when the golden gate says the set is stale, deploy runs `pnpm eval:golden` and continues after committing nothing (it reports that golden-pass.json changed and must be merged by PR); when migrations are pending, deploy runs `pnpm db:migrate` after the migration gate's own safety checks pass. Preflight before tests: wrangler binary present, RT_INGEST_TOKEN set, clean tree.
4. Parallel stage: vitest (maxWorkers 4 stays), the three tsc passes (added to the gate, optionally incremental), audit (only when pnpm-lock.yaml changed), build + budget, SBOM run concurrently; the run fails if any fails.
5. Test skip: hash of (src, test, web, pnpm-lock.yaml, vitest/tsconfig) stored with the last passing run; equal hash => skip the full test run and say so in the evidence. Any difference => full run.
6. Evidence records the risk class, canary durations and whether tests were skipped, so the hub can audit the shortcuts.

## Constraints
Heavy jobs via heavy.sh; vitest stays capped at 4 workers; files under 800 lines; scripts are .mjs with tests under test/; deploy procedure and gate semantics stay compatible with scripts/deploy.mjs flags (--no-canary, --allow-audit, --evidence-only).

## Verification
Before/after timings on the same routine change and on a risky one (a dry run of the classifier plus one real deploy of each class), measured wall clock per stage and reported on RT-1530. Rollback still triggers on a forced failing probe in a dry run.

## Left to the builder
File layout of the new modules, exact allowlist patterns beyond those listed (default to risky), parallelism mechanics, whether tsc uses --incremental.

## Decisions from the builder check
Marked "call" = decided by the author, correctable.
- Early stop (call): stop early only when at least 20 healthy samples arrived in that phase. If 20 samples never arrive within the window, treat the change as risky and run the full risky windows (fail safe, never promote on thin data).
- Classifier base (call): the commit of the version currently at 100%, read from the last deploy evidence in the hub (deploy_log). Missing, failed last deploy, or not an ancestor of HEAD => risky.
- Test-skip hash (call): hash of every tracked file except docs/ and *.md, plus pnpm-lock.yaml. Stored in the signed evidence sent to the hub and in .provenance/last-pass.json. A pass counts only for the identical hash. Risky deploys never skip tests.
- Golden (call): if stale, deploy runs the eval and continues only when it passes; it saves golden-pass.json into the worktree and reports that a chore PR is needed (the builder verifies how checkGate compares so the next run does not see it stale again). A failing eval stops the deploy.
- Migrations (call): deploy applies pending migrations only after the migration gate's own checks pass (numbering, lock_timeout, backup note for destructive ones); a failed migration stops the deploy before upload; migrations make the change risky.
- Timing (owner, 2026-11-28): target is measured from the deploy command to verified live. Light: 5 min or less, about 3 min when tests are skipped on a hash match; the version upload overlaps the tests; post-promote canary stays 3 min. Risky: 10 min or less.
