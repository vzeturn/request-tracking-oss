# RT-1530 Fast Release Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut RT Hub deploys to 5 min or less for light changes (about 3 min when tests are skipped) and 10 min or less for risky ones, with no gate removed.

**Architecture:** Small pure modules under scripts/ (risk class, watch windows, test-skip hash, parallel runner) are unit tested, then wired into scripts/deploy.mjs. Deploy keeps its flags and gate order; gates become automatic, independent stages run concurrently, and canary windows follow the risk class.

**Tech Stack:** Node ESM .mjs scripts, vitest (test/*.test.ts importing ../scripts/*.mjs like test/canary.test.ts), wrangler, git.

**Spec:** docs/superpowers/specs/2026-11-28-rt-1530-fast-release-pipeline-design.md

## Global Constraints
- Light: gradual 90 s at 10%, post-promote 3 min, early stop at 20 healthy samples. Risky: gradual 5 min, post-promote 15 min (today's values).
- SLO unchanged: DEFAULT_SLO in scripts/canaryCore.mjs (p95 3000 ms, warmup 1, min samples 20/3).
- Unknown path, missing base, failed last deploy, base not an ancestor of HEAD => risky. Never promote light on fewer than 20 samples; fall back to the risky windows.
- Risky deploys never skip tests. maxWorkers stays 4. Files under 800 lines. Heavy runs via ~/.claude/scripts/heavy.sh.
- Existing flags keep working: --no-canary, --allow-dirty, --allow-audit, --evidence-only, --full-deploy, --gradual-minutes, --canary-minutes, --request.
- Targets are measured from the deploy command to verified live.

## Review Focus
- Rename or move of a risky file (git diff --name-status shows R): classify by both old and new path.
- Deleted file under migrations/ or src/auth*: risky.
- Empty diff (HEAD equals base): light, tests skippable only if hash matches.
- Probe samples fewer than 20 in the light window: extend to the risky window, do not promote early.
- Lockfile changed but only in a dev dependency: audit still runs (any lockfile change).
- Parallel stage where one task fails while others still run: all processes are awaited, the failure is reported, deploy stops before upload promotion.
- Last-pass file corrupt or from a different hash: full test run.

## File Structure
- Create `scripts/riskClass.mjs`: path allowlist and classifier.
- Create `scripts/watchPlan.mjs`: windows per risk class and the thin-data rule.
- Create `scripts/testSkip.mjs`: tree hash and last-pass record.
- Create `scripts/parallel.mjs`: run named async tasks concurrently, await all.
- Modify `scripts/canaryCore.mjs`: early stop in runCanary.
- Modify `scripts/deploy.mjs`: preflight, auto gates, parallel stage, class-driven windows, evidence fields.
- Tests: `test/riskClass.test.ts`, `test/watchPlan.test.ts`, `test/testSkip.test.ts`, `test/parallel.test.ts`, extend `test/canary.test.ts`.

### Task 1: Risk classifier
**Files:** Create `scripts/riskClass.mjs`; Test `test/riskClass.test.ts`.
**Interfaces:**
- Produces: `classifyChange(changes: Array<{status: string, path: string, oldPath?: string}>): {risk: 'light' | 'risky', reasons: string[]}` and `changesSince(base: string): Array<{status, path, oldPath?}>` (parses `git diff --name-status -M base HEAD`).
- [ ] **Step 1: Failing tests** (assertions): docs/x.md, CHANGELOG.md, test/a.test.ts, eval/golden-pass.json => light; migrations/0146_x.sql, src/auth.ts, src/services/dispatch*.ts, src/ai/modelRouter.ts, scripts/deploy.mjs, wrangler.jsonc, package.json, pnpm-lock.yaml, src/unknown/new.ts => risky; a rename from docs/a.md to src/auth.ts => risky; deleted migrations/0001.sql => risky; empty list => light.
- [ ] **Step 2:** Run `pnpm exec vitest run test/riskClass.test.ts`; expect FAIL (module missing).
- [ ] **Step 3:** Implement allowlist-first (light only when every path matches the light list); reasons list each risky path.
- [ ] **Step 4:** Run the test; expect PASS.
- [ ] **Step 5:** Commit `feat(deploy): risk classifier for release windows (RT-1530)`.

### Task 2: Watch plan and early stop
**Files:** Create `scripts/watchPlan.mjs`; Modify `scripts/canaryCore.mjs` (runCanary); Test `test/watchPlan.test.ts`, `test/canary.test.ts`.
**Interfaces:**
- Consumes: Task 1 risk values.
- Produces: `watchPlan(risk): {gradualSeconds: number, postMinutes: number, earlyStopSamples: number | null}` returning light {90, 3, 20}, risky {300, 15, null}; `runCanary({... earlyStopSamples})` returns a result with `samples` and `earlyStopped: boolean`; `needsRiskyWindow(result, plan): boolean` true when light finished with fewer than earlyStopSamples samples.
- [ ] **Step 1:** Tests: watchPlan values above; runCanary with earlyStopSamples 20 and 20 healthy samples at t=60 s stops and reports earlyStopped true; 12 samples in the full window reports earlyStopped false and needsRiskyWindow true; an unhealthy sample still triggers rollback before early stop.
- [ ] **Step 2:** Run both test files; expect FAIL.
- [ ] **Step 3:** Implement; early stop applies only after the existing warmup sample and only when evaluateSlo is healthy.
- [ ] **Step 4:** Run; expect PASS. **Step 5:** Commit.

### Task 3: Test-skip hash
**Files:** Create `scripts/testSkip.mjs`; Test `test/testSkip.test.ts`.
**Interfaces:**
- Produces: `treeHash(root?: string): string` (sha256 over `git ls-files` contents excluding docs/ and *.md, plus pnpm-lock.yaml); `readLastPass(file?: string): {hash: string, at: string} | null`; `writeLastPass(hash: string, file?: string): void` (default .provenance/last-pass.json); `canSkipTests(risk, hash, last): boolean` true only for light with equal hash.
- [ ] **Step 1:** Tests in a temp git repo: editing docs/x.md keeps the hash; editing src/a.ts changes it; corrupt JSON in the file reads as null; canSkipTests false for risky even with equal hash.
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement. **Step 4:** Run; expect PASS. **Step 5:** Commit.

### Task 4: Parallel runner and preflight
**Files:** Create `scripts/parallel.mjs`; Test `test/parallel.test.ts`.
**Interfaces:**
- Produces: `runParallel(tasks: Record<string, () => Promise<{ok: boolean, detail?: string}>>): Promise<{ok: boolean, results: Record<string, {ok: boolean, ms: number, detail?: string}>}>`; `preflight(env, exists): string[]` returning missing items among the wrangler binary (node_modules/wrangler/bin/wrangler.js) and RT_INGEST_TOKEN (token also acceptable from the ingestToken() path).
- [ ] **Step 1:** Tests: three tasks, one failing, all awaited, ok false, per-task ms recorded; preflight lists both missing items.
- [ ] **Step 2-5:** red, implement, green, commit.

### Task 5: Wire deploy.mjs
**Files:** Modify `scripts/deploy.mjs` (243 lines now; keep under 800; move new helpers into the modules above).
**Interfaces:** Consumes Tasks 1-4. Base commit = first 12 hex chars of the message of the version at 100% (the upload message is `<sha12> <subject>`), accepted only if `git merge-base --is-ancestor`; otherwise risky.
- [ ] **Step 1:** Add a dry-run flag `--plan` that prints {risk, reasons, windows, willSkipTests} as JSON and exits before any wrangler call. Test by a script-level test running `node scripts/deploy.mjs --plan --allow-dirty` and asserting JSON keys.
- [ ] **Step 2:** Preflight before the gates; when golden is stale run `pnpm eval:golden` and continue only on pass, printing that golden-pass.json needs a chore PR (verify first how checkGate compares so the next run is not stale); when migrations are pending run `pnpm db:migrate` after migration checks pass, stop on failure; any migration makes the change risky.
- [ ] **Step 3:** Run the parallel stage: tests (or skip), three tsc passes (typecheck), audit when pnpm-lock.yaml changed, build + budget, SBOM; start `wrangler versions upload` in the same stage once build output is ready; stop before promotion if any task fails; write last-pass on success.
- [ ] **Step 4:** Use watchPlan for the 10% stage and post-promote canary; when needsRiskyWindow, extend to the risky gradual window before promotion. --gradual-minutes and --canary-minutes override.
- [ ] **Step 5:** Add risk, reasons, windows, testsSkipped and per-stage ms to the evidence and to a final `deploy_timings` log line.
- [ ] **Step 6:** Run `pnpm exec vitest run test/riskClass.test.ts test/watchPlan.test.ts test/testSkip.test.ts test/parallel.test.ts test/canary.test.ts test/bluegreen.test.ts test/goldenGate.test.ts test/migrationGate.test.ts`; expect all PASS. Commit; open PR (no deploy).

### Task 6: Measure and deliver
- [ ] **Step 1:** After merge, deploy one light change (a docs or copy change) and one risky change through the new flow; record `deploy_timings` for each.
- [ ] **Step 2:** Compare with the baseline (25 min full, 9 min at best) on RT-1530 with numbers; confirm a forced failing probe in a dry run still rolls back. Deliver with numbered verification.
