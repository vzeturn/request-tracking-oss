# ADR 0159: Stored playwright checks run in the Worker browser; owner page of acceptance blockers

- Status: accepted (2026-11-28, RT-1473 part 2). Builds on ADR 0136 (stored acceptance checks), ADR 0156 (owner waiver,
  acceptance sweep, `list_acceptance_blockers`), ADR 0155 (read-only evidence reads).

## Context

RT-1473 asked for four things. Part 1 (ADR 0156) shipped the owner waiver, the acceptance sweep, the MCP blocker report
and `read_repo_evidence` over committed test logs and e2e bundles (`src/services/acceptRepoEvidence.ts`,
`src/services/acceptFiles.ts`). Two gaps remained:

1. Stored `playwright` checks were never run: the Worker had no browser runner, so every UI criterion stayed
   `stored_not_run` and could not count as evidence, even on public demo pages.
2. The blocker report existed only as an MCP tool; the owner had no page that lists every delivered request with the
   exact reason it still waits.

## Decision

- `src/services/acceptUiRun.ts` runs a stored playwright spec in the Worker's Browser Rendering binding (`BROWSER`):
  - read-only: every request other than GET/HEAD/OPTIONS is aborted and counted in the detail;
  - only the project's hosts (ops console + http verifier hosts) or, with `target: "demo"`, its enabled entry in the demo
    registry (`project_demos`); a step that leaves those hosts fails;
  - never signs in: a page that lands on a sign-in path answers `stored_not_run` ("asks to sign in");
  - refuses to fill a sensitive field (password, OTP, PIN, card, token, secret, CCCD, API key), at most 20 steps,
    fields at most 200 characters, 10 s per step;
  - a missing or failing browser answers `stored_not_run` / `error` with the reason, logged, never swallowed.
- `runChecks` uses it on manual runs only (`run_acceptance_checks`, the acceptance sweep), at most 3 browser runs per
  call, never at deliver. `run_acceptance_checks` takes `target: "stored" | "demo"`; demo results are prefixed with
  the demo origin.
- The sweep (every 5 minutes) keeps a browser result younger than 6 hours (`UI_SWEEP_RERUN_MS`) instead of opening the
  browser again, so a stuck request costs at most 3 browser runs per 6 hours; an explicit run always runs.
- `GET /api/acceptance-blockers` (staff only) serves `listAcceptanceBlockers`; the owner page `/acceptance`
  (`web/src/pages/AcceptBlockers.tsx`, owner nav) lists "Still waiting" with one pill per blocker and whether an owner
  waiver may cover it, and "Ready to accept" for requests the next sweep will accept.

## Consequences

- UI criteria on public pages (for example Check-In guest pages on the demo) become real pass/fail evidence that the
  blocker report and the sweep see (`stored_check_failing`).
- Pages behind a sign-in (PadOrder PIN, PMS TOTP) still answer `stored_not_run`; the honest status stays, and those
  lines need repo evidence, a project read tool (ADR 0157) or an owner waiver.
- The `run_acceptance_checks` description and schema changed, so `eval/golden-pass.json` must be refreshed with
  `pnpm eval:golden` before merge (test/goldenGate).
- No migration: `project_demos` and the `BROWSER` binding already exist.
