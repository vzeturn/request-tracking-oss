# 0131 — Programmatic tool calling for the ops agent (RT-1073)

Status: accepted (default off)

## Context
Claude Code's Code Mode runs only in interactive terminal sessions, so it cannot apply to the iMac worker, cloud routines or the hub.
The hub calls the Messages API itself (`src/ai/opsAgentLoop.ts`), where the equivalent is programmatic tool calling (PTC):
the `code_execution_20260120` tool plus `allowed_callers` on each ops tool, so the model calls several console tools from one code run.

## Decision
- Setting `ai_ops_ptc` (`src/services/ptcSetting.ts`), off unless `1`, `on` or `true`. It is a row in `settings`: flipping it needs no deploy.
- With it on, `runOpsModel` takes the hub-side loop (it needs a transport). `runHubOpsModel` lists the code-execution tool, adds
  `allowed_callers` to every tool, reuses the response's `container` id, and answers tool_use blocks that carry a code-execution `caller`
  with a user message of tool_result blocks only. CONCLUDE_NOW text is held back while the code waits for results, because the API refuses
  other blocks there; the call, USD and time caps still stop the run.
- Allowed and blocked tools are unchanged: a tool outside the allowed set is never listed, so code cannot call it.
- `ops_runs.ptc` (migration 0119) records the arm; `ptcAb(env, since)` returns runs, completion rate and USD per run / per completed job per arm.

## Rollout
1. Turn `ai_ops_ptc` on for a stretch of real ops runs; the hub-wide budget and per-job caps (`opsLimitsAt`) apply unchanged.
2. Read `ptcAb`. Make PTC the default only if USD per completed job falls and the completion rate holds; otherwise leave it off.
