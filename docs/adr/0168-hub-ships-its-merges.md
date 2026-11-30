# ADR 0168: The hub ships its merges (deploy, version check, verify on the running product, deliver)

- Status: accepted (2026-11-29, RT-1621 slice 2). Builds on ADR 0163 (hub code workspace), ADR 0165 (full code mode,
  the hub merges its own pull request) and ADR 0167 (hub as owner proxy, self-accept with post-release watch).

## Context

Since ADR 0165 the hub edits, tests and merges a code request on the code runner. A session still had to deploy the
merge, check it on the running product and deliver. For the simple, non-risky work the hub takes, this last step is
mechanical: run the repo's own deploy gate, see that the new version runs, check each acceptance criterion and write
the deliver lines. Leaving it to a session costs a session start per request and keeps the request open for hours.

## Decision

1. **Entry: slice 1's merge hook.** `shipOnMerged(env, merged)` (around `queueShip`) is wired as `HubCodeDeps.onMerged`.
   Only the final slice (`final = true`) is queued, and only when shipping is on and the project opted in. A merge the
   plan refuses gets a `skipped` row that says why, so the audit shows every merge the hub did not ship. The hook's
   answer (the row state, `later` for a non-final slice, `failed` when queueing threw) picks the merge note's wording:
   "Hub sẽ tự triển khai và bàn giao" when the hub ships, so sessions do not deploy in parallel. A queueing error is
   logged (`hub_ship_queue_failed`), told in the note (sessions deploy) and never undoes the merge.
2. **Gating** (`src/services/hubShipPlan.ts`):
   - setting `hub_code_ship` (`off` | `on`), on by default while `hub_easy_until` is unset or ahead;
   - opt-in per project in setting `hub_ship_projects`, a JSON object
     `{ "<project id>": { "deploy": "<repo gate>", "version_url": "https://…/health/version", "secrets": ["NAME"], "pages": ["https://…"], "timeout_s": 1800 } }`.
     The deploy command is plain words joined by ` && ` only; secret names are upper-case and never runtime, cache or
     stamp names (PATH, HOME, TMPDIR, NODE_OPTIONS, GIT_*, MISE_*, HUB_SHIP_*, SOURCE_VERSION and similar). **Version
     stamp:** the job dir is the merge's tree on a synthetic `base` commit, so `git rev-parse HEAD` is not the merge.
     The gate gets `HUB_SHIP_SHA` (and `GIT_COMMIT`, `SOURCE_VERSION`, the same 40-character merge SHA) and must stamp
     the build's version from it, or `version_url` never shows the merge and every ship is handed off;
   - never ships: a request that is not approved, needs the iMac, is on owner hold, waits on anyone, is owner-only,
     is urgent, was marked risky by the model router, or hits the risk floor (`riskOf` at rule tier standard:
     money, auth, migrations, data deletion, prod ops, risky paths, severe bugs).
3. **Deploy on the code runner** (`deploy/code-runner/ship.mjs`, `src/services/hubShipRunner.ts`). The runner job is
   the default-branch archive, and its head must be the merge SHA (a later commit nobody checked is a handoff). The
   hub reads the project's kit (dl-vault) and sends only the secret names the project declares, in the start call's
   body over HTTPS. The runner puts them in the gate's environment only: never on disk, every value masked out of the
   output (and masked again on the hub before storing), and the job directory is wiped when the gate ends. The gate
   runs in the background; the hub polls it.
4. **Exit codes** (the bluegreen contract): 0 ok, 1 refused, 2 rolled back, 3 downtime. Only 0 goes on. Anything else,
   a timeout, a lost result, a version that does not show the merge within 15 minutes, a criterion not met or a
   refused deliver is an internal comment, a `hub_ship_handed_off` event and a handoff to sessions. There is no retry.
5. **Verify.** `GET version_url` must show the merge SHA (event `hub_ship_deployed`). Then one AI pass on the strong
   tier (`acceptCheck.complex`, the 'accept' budget) checks each criterion on the running product through read-only
   tools only: the project's console read tools, `read_repo_changes`, and the declared public pages the hub fetched
   by GET. Each criterion it saw becomes a numbered line "N. criterion: where checked -> what seen". Lines it cannot
   check (a device, real customer data, the partner's confirmation) go to `partner_check`, which ADR 0167's
   self-accept then settles.
6. **Deliver** as the new owner-kind actor `HUB_SHIP_ACTOR` ("AI hub (triển khai và bàn giao)", listed in
   `HUB_OWNER_ACTOR_NAMES`). The order is start, `log_work` (0.1 h, 0 VND, never billed), then deliver with the
   verification, `partner_check`, `tests {command, passed, failed}` read from the gate's summary (or
   `no_tests_reason`), `no_tasks_reason` and `no_screenshot_reason`. If the deliver is refused after start, the
   request is set waiting (scheduled, 10 minutes) so it never sits in progress with nobody on it.
7. **Resumable, one ship at a time.** The state lives in `hub_ship_jobs` (migration 0148: state, deploy exit, deploy
   tail, version seen, verify lines, partner check, calls and cost). Each cron tick moves the oldest active row one
   step (queued, deploying, verifying), so a gate longer than a tick is polled again on the next one. The cron job
   `hub_ship` is pausable. Ticks overlap (every 5 minutes, a wall of 14), so see 8 for how a row is held.
8. **Review fixes (RT-1621 review, 2026-11-29).**
   - *Atomic steps.* Every state change is a compare-and-set (`UPDATE ... WHERE id = ? AND state = ?`, go on only when
     one row changed), and a tick first takes the row's lease (`lease_until`, 20 minutes, longer than a tick; taken
     only when NULL or past, released at the end of the step). Two overlapping ticks deploy and verify once. A queued
     row that already has a runner job (its tick died after opening it) is polled first: a gate that started moves to
     deploying, an unknown one is closed and started fresh; never two gates for one merge.
   - *Picking.* Verifying and deploying rows go first; one gate at a time across projects and one row per project in
     flight. A queued row whose request another holder has claimed is passed over (the next row goes), and marked
     skipped after the claim wait.
   - *Deadline.* ops passes the tick's wall (`startedMs + CRON_WALL_MS`); with under 3 minutes left a tick starts no
     gate and no verify pass (the next tick does).
   - *Runner exclusivity.* A ship runs alone on the runner: the ship start answers 409 while any other job is open, and
     the runner answers 429 to new jobs while a ship job is open or its gate runs. The hub reads `/health` before it
     opens a ship job; a busy runner (capacity, 409 or 429) leaves the row queued for the next tick, never a handoff.
     Before and after the gate the runner kills every process of the job user (no code job's leftover can watch the
     gate's secrets) and gives the gate its own HOME, TMPDIR and package caches under the job dir, never the shared
     `/cache` (a code job could have poisoned it); the job dir and its caches are wiped after. The toolchains under
     `/opt/mise` and the global npm tools are root-owned and read-only to the job user, checked at build.
   - *One request per project in the code lane* (owner rule 2026-11-29, `src/services/hubCodeHolds.ts`). The hub code
     lane starts a new job, a plan slice or a resume only on a project with no other request's open hub job, active
     plan or ship job (queued, deploying, verifying), no live cloud session (the dispatcher's own `busySql`) and no
     request claimed by another holder; one tick starts at most one job per project (still side by side across
     projects), and never one that needs the iMac.

## Consequences

- A simple merged request can close with no session at all, and with evidence read on the running product.
- A project must opt in with a gate that honours the bluegreen exit codes and a version endpoint that shows the SHA.
- The runner image must carry the deploy tools the gate needs (wrangler, flyctl). Until it does, the gate fails and
  every ship is handed off, which is safe.
- A merge that contains a migration usually makes the gate refuse (exit 1, pending migrations), which is a handoff.
- Ship gates download their packages each time (fresh per-ship caches, network needed) and a project that pins a
  toolchain version the image lacks cannot install it into the read-only `/opt/mise` (it fails, which is a handoff).
- A ship waits while code jobs keep the runner busy (no reservation); an open ship job blocks new code jobs until its
  gate ends or the runner reaps it.
- The project check of the code lane is read before work starts, not taken atomically: two overlapping ticks may both
  pass it in the same second (each request's own claim stays atomic).
- Deploy tokens now pass through the runner. They are scoped per project, live only in one job's environment and are
  masked in two places, but a gate that prints a token in a transformed form (base64, split) would not be caught.
