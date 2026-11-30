# ADR 0136: Acceptance criteria as runnable checks (RT-1050 slice D)

- Status: accepted (2026-11-24). Builds on ADR 0124 (verifier registry) and the deliver gate of slice C.

## Context

A delivery says "checked on the running product" in prose. The acceptance criteria written with the request are
never turned into something a machine can re-run, so a regression after delivery is found by a person.

## Decision

- **Extraction** (`src/services/acceptanceChecks.ts`, pure): each criterion line is read sentence by sentence and clause by
  clause. A check needs a target on the project's own host and a verifiable expectation; everything else is returned as
  `unchecked` (whole criterion, with a reason) or `partial` (a sentence of a partly checked criterion), never dropped.
  - `http_probe`: `{method GET|HEAD, url, expect_status, negate_status, expect_body_contains, negate_body}`. Status comes
    from a cue ("trả 200", "returns 404", "không phải 500"), body from a quoted text after a cue ("hiển thị", "contains").
    No status but a body: status 200 is implied. Mutating methods (POST/PUT/PATCH/DELETE) are never probed.
  - `playwright`: `{url, steps[]}` with `goto | click | fill | expect_text | expect_visible`, selectors only from backticks
    (`#id`, `.class`, `[attr]`); a script string (`playwrightScript`, every value through `JSON.stringify`) is stored for
    regression. Fill steps that mention a password, token, secret or OTP are refused (`sensitive_input`).
  - `dl_agent_aggregate`: `{aggregate, op eq|ne|gt|gte|lt|lte, value}`; needs a quoted aggregate name and an explicit operator.
- **Negation** is per clause, not per criterion or sentence: "không phải", "không", "chưa", "must not", "does not", "never",
  "no longer", "without", "no" invert the expectation of their own clause only; text inside quotes is never a cue. Two
  negations in one clause, or two status codes in one clause ("200 hoặc 301"), are `ambiguous_*` and left unchecked.
  ("chưa" not yet and "chứa" contains fold to the same ASCII and are told apart before folding.)
- **URLs**: only `https` on a host of the project, compared as `URL.host`. The project's hosts are the host of its admin
  console (`project_ops.mcp_url`) and the hosts of its `http` verifiers: both set by the owner or the iMac agent, never by
  criteria text or a cloud pass. No credentials in the URL, no `//host` or `\` paths (they change the host), fragments
  dropped, query strings kept as written, a `/path` joins the first host without doubling slashes. Brackets are balanced
  when cutting a URL out of prose (`(see https://x/a)`, `[t](https://x/a)`, `/wiki/A_(b)`); an unclosed bracket is
  `malformed_url`. Without a known host nothing is probed (`no_project_url`).
- **Runner** (`src/services/acceptanceRunner.ts`): `http_probe` runs with `fetch`, 8 s timeout, `redirect: manual`; a
  redirect is followed (3 hops) only to another page of the same host, and not at all when the check expects a 3xx. The
  stored spec is re-validated (host included) before every run. `playwright` and `dl_agent_aggregate` have no runner in the
  Worker: status `stored_not_run`, counted separately, never a pass. An unreachable host or a timeout is `error` and blocks
  like a `fail`.
- **Mutation quality**: for each probe that passed, mutants must FAIL against the same response: the inverted status
  expectation, the inverted body expectation, and the unchanged check against a degraded response (503, empty body: a check
  that still passes there cannot tell a working page from a dead one). Score = caught / total, per check
  (`acceptance_checks.mutation_score`) and per run (`mutants_total`, `mutants_caught`); the request's score is the sum.
  Checks that did not pass or did not run are not scored (`null`, not 0).
- **Deliver hook** (`workflow.ts`, 1 line + 1 deferred line): a request with stored checks has them run at deliver. Any
  `fail` or `error` stops the deliver with `409 ACCEPTANCE_CHECKS_FAILED` listing each check, unless the deliver carries
  `skip_acceptance_checks` (a reason of 10+ characters), logged as event `acceptance_checks_skipped`. Every run writes an
  `acceptance_checks` event with counts and the unchecked count. A request with no stored checks is untouched: checks are
  opt-in per request through `generate_acceptance_checks`. After the deliver stood, checks that did not fail become
  `regression = 1` (the project's regression suite). The last run of each check is part of the signed delivery bundle
  (`predicate.acceptance_checks`).
- **MCP** (`src/mcp/acceptanceTools.ts`): `generate_acceptance_checks {id}`, `list_acceptance_checks {id | project,
  regression?, limit?}`, `run_acceptance_checks {id}`. Owner and agent actors (the iMac and a cloud pass, which is an agent);
  partner and viewer get 403. None is in the cloud `DENIED` list.
- **Data** (migration 0123): `acceptance_checks` (spec JSON, `spec_key` sha256 for idempotent regeneration, `state`
  active|superseded, `regression`, `mutation_score`, last status) and `acceptance_check_runs` (one row per execution).

## Not in this slice

- No Playwright or dl-agent execution: those kinds are stored and listed, run by a later runner outside the Worker.
- No cron over the regression suite; `list_acceptance_checks {project, regression: true}` is the hook for it.
- No automatic generation at deliver: an agent calls `generate_acceptance_checks` first, so a heuristic miss cannot block
  requests nobody opted in.
- Extraction is a heuristic for Vietnamese and English; it is conservative on purpose (an unclear sentence is `unchecked`).
