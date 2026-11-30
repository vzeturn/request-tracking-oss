# RT-0605: cloud sessions push their own AI token usage (plan + implementer brief)

Status (handoff 2026-11-21 ~16:00 UTC, branch cloud/rt-0605, pushed): part 1 code done and reviewed.
- Done: endpoint /api/ingest/cloud-ai-usage (dispatch token, machine cloud-a1/a2, attribution to requests handed to the
  account), migration 0089 (additive), per-request split in measuredAi (same project only), cloud push never takes over a
  machine row, dispatch.ts stores the batch account, vite serves /cloud/ai-usage-push.py, lead.sh pushes at each run.
  Review opus PASS (1 Medium + 1 Low fixed); vitest 31/31 on the touched files, python 7/7, tsc root+web clean;
  golden set passed (triage 97, accept 86.5, signals 95, health 98.3) and eval/golden-pass.json committed.
- The previous session lost its cloud pass (its /tmp/dispatch.json was overwritten by a local test), so record_review,
  save_handoff and declare_scope for src/mcp/dispatch.ts, web/vite.config.ts were NOT sent to the hub. Do them first.
- Next: merge origin/master (moved: RT-0603/0604 touched guarded files, so re-run `node scripts/golden-gate.mjs`; if it
  fails re-run `pnpm eval:golden`), PR "RT-0605: ...", merge, `pnpm db:migrate` (0089) + `pnpm run deploy`, verify after
  one cloud batch: `SELECT * FROM ai_session_usage WHERE machine LIKE 'cloud-%'` has tokens > 0 and the next cost_runs
  sources.ai_measured.by_request lists that request.
- Part 2 (backfill 20-21/11): D1 has no per-session record of cloud sessions (389 dispatch_batches since
  2026-11-20T12:02Z, account column empty before 0089). Measured: only the transcripts of sessions still alive can be
  pushed. Estimate the rest from cloud_effort.minutes per request × the measured VND/minute of cloud-* rows, logged as
  ƯỚC TÍNH (not mixed with measured rows); the brief forbids log_work from a cloud pass, so decide where the estimate lives
  (owner question via set_waiting if needed).


## Goal (part 1)
Today `ai_session_usage` only has `machine = iMac` rows: AI used by cloud sessions is never billed. After this change every
cloud lead session pushes the token usage of its own Claude Code transcripts to the hub, tagged `cloud-a1` / `cloud-a2`
(the Claude account of its dispatch token) and tied to the requests it worked, so measured AI covers cloud work.

Acceptance (from the request):
- After one cloud request, `ai_session_usage` has a `cloud-*` row with tokens > 0, and the next `cost_runs` row's
  `ai_measured_vnd` includes it (plus a per-request split, see below).
- Ingest authenticates with the session's dispatch token (no `RT_INGEST_TOKEN` in the session).
- `src/services/sessionRuntime.ts` keeps excluding `machine LIKE 'cloud%'` from the iMac budget cap (do not touch it).

## Design
1. **Hub endpoint** `POST /api/ingest/cloud-ai-usage` (in `src/index.ts`, logic in new `src/services/cloudAiUsage.ts`):
   - Bearer = dispatch token; account via `accountOfDispatchToken`-style lookup in `src/services/accountLanes.ts`
     (the function at accountLanes.ts:152-157 maps `CLOUD_DISPATCH_TOKEN` → `account-1`, `CLOUD_DISPATCH_TOKEN_2` →
     `account-2`; reuse it, do not duplicate the comparison). Unknown token → 401. `machine` is derived server side:
     `account-1` → `cloud-a1`, `account-2` → `cloud-a2`; the body cannot choose it.
   - Body `{ records: SessionUsageIn[], requests: string[] }` (requests = codes the session worked, e.g. "RT-0553").
     Records are stored through the existing `ingestSessionUsage` path (src/services/sessionUsage.ts) so pricing,
     validation, MAX_RECORDS and the idempotent upsert stay identical (a re-push replaces the row).
   - Attribution: new table `ai_session_requests (session_id TEXT, request_id INTEGER, account TEXT, created_at, PRIMARY
     KEY (session_id, request_id))`. Only requests that were really handed to that account in a dispatch batch are
     accepted (add `account TEXT NOT NULL DEFAULT ''` to `dispatch_batches`, set it in `src/services/batches.ts` where the
     batch row is inserted, line ~68, from the account of the dispatching bearer); other codes are ignored and reported
     back in the response (`ignored_requests`). `project_id` of each record = the project of those requests when the
     record has none.
   - Rate/size guard: same MAX_RECORDS; at most 50 request codes.
2. **Measured AI per request**: in `src/services/measuredAi.ts` add a pure split: a session's priced cost (the same
   priced amount measuredAi already computes per row, after the plan-share factor) divided evenly across the requests in
   `ai_session_requests` for that session; sessions without attribution stay project-level only. Expose `by_request`
   (code → VND) in the MeasuredAi result and keep it in the cost run's stored snapshot/note so a cost run shows each
   request's measured AI. `total_vnd` must not change because of the split (sum of by_request ≤ total).
3. **Migration** `migrations/0089_cloud_ai_usage.sql`: additive only (CREATE TABLE IF NOT EXISTS, ALTER TABLE ADD
   COLUMN), `-- lock`-free D1 style like 0066. Add it to the migration list in `test/d1.ts`.
4. **Push from the session**: `agent/ai_usage_push.py` gets a cloud mode: `--cloud` (or env `RT_CLOUD_PUSH=1`) reads the
   dispatch token from `~/.config/rt-cloud/token`, reads request codes from `/tmp/dispatch.json` (items[].code, and a
   small state file `~/.config/rt-cloud/requests` that accumulates every code this session was handed), collects this
   machine's transcripts (`~/.claude/projects`, DAYS_BACK as now) and POSTs to `/api/ingest/cloud-ai-usage`. It never
   prints the token. Tests in `agent/test_ai_usage_push.py` (python unittest, existing style).
   The hub must serve the script to the session: copy it to `web/public/cloud/ai_usage_push.py` is NOT allowed (two
   copies drift); instead `lead.sh` downloads `$HUB/cloud/ai-usage-push.py` — add a build step or a Worker route that
   serves `agent/ai_usage_push.py` verbatim (check how `web/public/cloud/lead.sh` is served and pick the simplest way
   that keeps one source; document it).
5. **lead.sh**: at the start of every run (before asking for a batch) and on every "end the session" path, run the push
   once in the background-safe way (`timeout 60 python3 ... || echo "ai usage push failed: <reason>"`), never blocking
   the dispatch loop, never printing the token. Append the codes of each new batch to `~/.config/rt-cloud/requests`.
6. **Docs**: ADR `docs/adr/0095-cloud-session-ai-usage.md` (context, decision, consequences), `docs/COSTS.md` section
   (if the file exists; otherwise the doc where ADR 0066 measured AI is described), CHANGELOG `## Unreleased → ### Added`
   line written for the owner (what they see differently).

## Files (declared scope; do not edit anything else)
agent/ai_usage_push.py, agent/test_ai_usage_push.py, web/public/cloud/lead.sh, src/index.ts, src/services/sessionUsage.ts,
src/services/measuredAi.ts, src/services/costRollup.ts, src/services/batches.ts, src/services/cloudAiUsage.ts (new),
migrations/0089_cloud_ai_usage.sql (new), test/d1.ts, test/sessionUsage.test.ts, test/measuredAi.test.ts,
test/cloudAiUsage.test.ts (new), test/batches.test.ts, docs/adr/0095-cloud-session-ai-usage.md (new), docs/COSTS.md,
CHANGELOG.md, this plan. `src/services/accountLanes.ts` is read-only (import from it). If you truly need another file,
stop and say so in the report instead of editing it.

## Rules
- Repo: Cloudflare Worker + D1, TypeScript strict, vitest; Dapper-free SQL with bound parameters only; no empty catch;
  files ≤ 800 lines; Conventional Commits; English code/comments; UI/user text Vietnamese.
- Write a failing test first for the endpoint (auth, machine derivation, attribution validation) and for the split.
- Do not run `pnpm eval:golden`, do not deploy, do not push, do not merge. Commit on `cloud/rt-0605` in the worktree.
- Check commands (run all, report real counts):
  `npx vitest run test/cloudAiUsage.test.ts test/sessionUsage.test.ts test/measuredAi.test.ts test/batches.test.ts test/costRollup.test.ts`
  (plus any test file that imports a file you changed: find with `grep -l`), `python3 -m unittest agent/test_ai_usage_push.py`,
  `npx tsc --noEmit`, `npx eslint <changed ts files>`, `node scripts/golden-gate.mjs` (must stay ok; if it fails because a
  guarded file changed, report it, do not run golden).
- Report to `/tmp/rt/review/rt-0605-impl.md`: what changed per design point, decisions taken, commands + counts, open risks.
  Reply ≤ 8 lines: status, commit SHA, test counts, report path.
