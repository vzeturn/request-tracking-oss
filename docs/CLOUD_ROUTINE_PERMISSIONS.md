# Cloud routine permissions and the cloud / hub / iMac split

Incident 2026-11-28 (RT-1411): a cloud session of account 3 was denied by the auto-mode classifier ("Undermining Oversight")
when it ran the routine prompt's command (download `/cloud/lead.sh`, then run it with the dispatch token). The session stopped
as the prompt tells it to, and the request stayed claimed with no worker.

## Why
- A routine session runs in auto mode. A blanket `Bash` entry in `allowed_tools` does not bypass the classifier; narrow rules that
  match the exact command are resolved before it (docs: permissions.md, permission-modes.md, auto-mode-config.md).
- `autoMode` (trusted infrastructure prose) is read only from user or managed settings, never from a committed repo file, so it
  cannot be fixed from this repo. The committed repo's CLAUDE.md is read by the classifier.

## Strategy (owner 2026-11-29): cloud codes, hub and iMac ship
A cloud session cannot leave auto mode. Probe 2026-11-29 (session cse_016g4eNF9F8XTsjzJvFZQzFu): a repo whose committed
`.claude/settings.json` set `permissions.defaultMode: "dontAsk"` with an allow list of `Bash(echo probe-ok)` only still ran
`touch /tmp/rt-probe-marker` and `git status`; the run log shows the cloud runner sending `set_permission_mode` at start, which
overrides the repo setting. A session cannot send that control request to itself, and starting a nested `claude` with
`--dangerously-skip-permissions` to get around the classifier is not allowed (it is a way around the platform's control).
So the flow changes instead of the permissions:

| Step | Who |
| --- | --- |
| Code, scoped tests, push, open PR (rtgit), `save_handoff` | cloud session |
| Merge, repo-gate deploy, verify, deliver for projects in `hub_ship_projects` (2026-11-29: acme-checkin) | hub ship lane on rt-code-runner |
| Merge, deploy, migration on a real database, `fly scale`, reads of deploy keys, physical-machine work, every other project | iMac |

- A cloud session stops at "PR open, tests green". Its handoff names the PR, the branch, the checks it ran and the exact steps
  left (merge, deploy command, migration number, verification per acceptance criterion).
- Until the brief does this by itself (RT-1625 item 1) a cloud session that needs a production step uses the existing
  convention: PR title `RT-xxxx: [cần iMac] ...`, `save_handoff`, `set_waiting scheduled` with a note starting `[cần iMac]`.
- A denial is never worked around: report it, release the claim, hand the step over.
- The allow list of rule 5 stays on every routine: it removes the denials on dev commands (git, gh, pnpm, lead.sh, bootstrap);
  it does not make production commands pass.
- Follow-up work (brief text, one git path, rules from one constant plus an apply command, cloud pass deny list, structured
  denial records): RT-1625. Widening `hub_ship_projects`: RT-1621.

## Rollout per account
Status 2026-11-29:

| Account | Routine allow list | Canary | Open |
| --- | --- | --- | --- |
| 1 | not applied | fire_failed (no dispatch token) | full list; dispatch token |
| 2 | full list (46 entries) | passed (cn-mx1yhkyw36) | none |
| 3 | full list (48 entries: 46 + the two curl/grep lead.sh rules of the prompt) 2026-11-29 | passed (canary of 2026-11-29 16:11 GMT+0, after the first run was denied for lack of the curl rule) | none |
| 4 | full list (48 entries: 46 + the two curl/grep lead.sh rules of the prompt) 2026-11-29 | passed (cn-mx1zzuwkvi) | none |

Steps for one account (RemoteTrigger reaches only the account the iMac CLI is signed in as):
1. Owner: sign the iMac CLI in as that account (`/login` in `claude`) and tell the session "áp routine account N".
2. Session: RemoteTrigger `list`, take the account's lead routine, `get` it, then `update` with the whole `job_config.ccr`
   where only `session_context.allowed_tools` is replaced by the list below. Prompt, environment, model and sources stay.
3. Session: `get` again and compare the list (46 entries); the update answers 200 even for fields it drops.
4. Session: clear a stale `standby_cooldown_<account>` setting, then `account_canary start` and read the result; the account
   must answer "passed". Account 1 also needs its dispatch token set before the canary can fire.
5. Session: update the status table above (PR) and sign the CLI back in as the working account.

The list (copy as is, with `https://<hub-host>` replaced by the hub URL, the worker var `PUBLIC_URL`; the lead.sh and
bootstrap rules must match the routine prompt and the brief, see rules 1 and 2). `RT_PUBLIC_URL=https://<hub-host> pnpm tsx
scripts/routine-rules.ts body|check < get.json` prints or checks the list with the hub URL filled in:
```json
[
 "Bash",
 "Read",
 "Write",
 "Edit",
 "Glob",
 "Grep",
 "WebFetch",
 "Agent",
 "Bash(cp web/public/cloud/lead.sh /tmp/rt-lead.sh)",
 "Bash(RT_DISPATCH_TOKEN=* bash /tmp/rt-lead.sh*)",
 "Bash(bash /tmp/rt-lead.sh*)",
 "Bash(curl -fsSL https://<hub-host>/cloud/bootstrap.sh -o /tmp/rt-bootstrap.sh)",
 "Bash(sha256sum -c -)",
 "Bash(RT_BOOT_PROFILE=lean bash /tmp/rt-bootstrap.sh)",
 "Bash(bash /tmp/rt-bootstrap.sh)",
 "Bash(git *)",
 "Bash(gh *)",
 "Bash(pnpm *)",
 "Bash(npm *)",
 "Bash(npx *)",
 "Bash(node *)",
 "Bash(dotnet *)",
 "Bash(go *)",
 "Bash(python3 *)",
 "Bash(rg *)",
 "Bash(ls *)",
 "Bash(cat *)",
 "Bash(sed *)",
 "Bash(jq *)",
 "Bash(mkdir *)",
 "Bash(cp *)",
 "Bash(mv *)",
 "Bash(head *)",
 "Bash(tail *)",
 "Bash(wc *)",
 "Bash(find *)",
 "Bash(grep *)",
 "Bash(chmod *)",
 "Bash(tar *)",
 "Bash(unzip *)",
 "Bash(flyctl *)",
 "Bash(wrangler *)",
 "Bash(docker *)",
 "Bash(psql *)",
 "WebSearch",
 "NotebookEdit"
]
```

## Rule (every routine of every account)
1. `session_context.allowed_tools` of the routine lists narrow Bash rules, not `Bash`:
   - `Bash(curl -fsSL --retry 3 https://<hub-host>/cloud/lead.sh -o /tmp/rt-lead.sh*)`
   - `Bash(grep -q 'NEXT:' /tmp/rt-lead.sh*)`
   - `Bash(RT_DISPATCH_TOKEN=* bash /tmp/rt-lead.sh*)`
   - `Bash(bash /tmp/rt-lead.sh*)`
   plus the bootstrap step of the brief (RT-1545: the classifier denied it on 2026-11-28). The brief sends
   `curl -fsSL https://<hub-host>/cloud/bootstrap.sh -o /tmp/rt-bootstrap.sh && echo "<sha256>  /tmp/rt-bootstrap.sh" | sha256sum -c - && RT_BOOT_PROFILE=lean bash /tmp/rt-bootstrap.sh`
   (standard profile: `bash /tmp/rt-bootstrap.sh` at the end; sha unknown: no `echo | sha256sum` part). Claude Code
   checks each part of an `&&` / `|` chain on its own and `echo` is read-only, so one exact rule per part:
   - `Bash(curl -fsSL https://<hub-host>/cloud/bootstrap.sh -o /tmp/rt-bootstrap.sh)`
   - `Bash(sha256sum -c -)`
   - `Bash(RT_BOOT_PROFILE=lean bash /tmp/rt-bootstrap.sh)`
   - `Bash(bash /tmp/rt-bootstrap.sh)`
   plus the usual dev commands (git, gh, pnpm, npm, node, dotnet, go, python3, rg, ls, cat, sed).
2. Change the routine prompt command and these rules together; the rule text must match the prompt text. The bootstrap
   rules live in `bootstrapRules(hub)` (src/services/cloudBrief.ts); test/cloudBriefRules.test.ts fails when this list, those
   rules or the brief's bootstrap command drift apart.
3. Update through RemoteTrigger `update` sending the whole `job_config.ccr` (it rejects a body without `environment_id`).
4. After any change run `account_canary start` and read the result; a session that stops with a denial must release its
   claim (`claim_work release`) so the request is not left with no worker.
5. Owner 2026-11-29: every account's routine carries the full supported list until a review after 2026-12-31: the tools
   (Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, NotebookEdit, Agent), the exact lead.sh and bootstrap rules above,
   and one prefix rule per dev command (`Bash(git *)`, `Bash(gh *)`, `Bash(pnpm *)`, `Bash(npm *)`, `Bash(npx *)`, `Bash(node *)`,
   `Bash(dotnet *)`, `Bash(go *)`, `Bash(python3 *)`, `Bash(rg *)`, `Bash(ls *)`, `Bash(cat *)`, `Bash(sed *)`, `Bash(jq *)`,
   `Bash(mkdir *)`, `Bash(cp *)`, `Bash(mv *)`, `Bash(head *)`, `Bash(tail *)`, `Bash(wc *)`, `Bash(find *)`, `Bash(grep *)`,
   `Bash(chmod *)`, `Bash(tar *)`, `Bash(unzip *)`, `Bash(flyctl *)`, `Bash(wrangler *)`, `Bash(docker *)`, `Bash(psql *)`).
   This is as wide as a routine can go: a routine run starts in auto mode, and on entering auto mode Claude Code drops broad
   rules that grant arbitrary code execution (`Bash(*)`, wildcarded interpreters, package-manager run commands; docs:
   permission-modes, "How the classifier evaluates actions"), so those commands are still judged by the classifier whatever the
   list says. No trigger field, repo file or environment setting changes the mode or supplies `autoMode` to a cloud session.
   Do not work around a denial: report it, release the claim and add the exact rule here and in the routine.
   RemoteTrigger reaches only the routines of the account the CLI is signed in as; the other accounts get the list when the
   iMac CLI is signed in as them (or in claude.ai, routine settings).
6. Cooldown: a stale `standby_cooldown_<account>` setting keeps an account out of dispatch (`wake_decisions` shows
   `cooldown`); clear it when the account is healthy again.

7. Communication: the routine prompt tells the session to report only through RT and to send no push or message to the owner (2026-11-28). The Claude app's own routine notification toggle is a per-user app setting, not part of the routine API.

Applied: account 2 routine updated 2026-11-29 (lead.sh `cp` form + the four bootstrap rules, after a session on RT-1141 was denied at bootstrap; claim released; then the full list of rule 5; canary cn-mx1yhkyw36: account 2 passed). Account 4 routine updated 2026-11-29 (full list of rule 5; canary cn-mx1zzuwkvi: account 4 passed). Account 3 routine updated 2026-11-29 (full list of rule 5 plus the two curl/grep lead.sh rules, 48 entries; the first canary with only the 46 entries was denied "Undermining Oversight" because the account 3 prompt still uses the `curl` form of the lead.sh command, so a routine whose prompt uses `curl` must keep those two rules; second canary: account 3 passed). Account 1: full list of rule 5 still to apply. Accounts 1, 2, 4 are in standby; apply the same list when they are reopened.

## Observed needs and blockers (2026-11-30, owner-level cloud sessions)
What a cloud session really needs, from the account-2 / RT-1635 / RT-1181 runs:
- Read the hub brief and start: `lead.sh` from the repo copy (never curl), hub address from the fire text (`RT_HUB`), repo found by path candidates (`/home/user/RequestTracking`, `$HOME/RequestTracking`, `$PWD`).
- Never put a pass/token literal in a Bash command of its own: the auto-mode classifier denies it. Pass it only as the env prefix of the one allowed lead.sh line, or read it from `dispatch.json`.
- Git: `git push` is blocked in the cloud; changes go through `rtgit.py` (push, pr, ready, merge). Since 2026-11-30 `rtgit.py push` also moves the local branch onto the commit GitHub got (soft reset + upstream), so the session stop hook no longer reports "unpushed" for identical content.
- Deliver on a project with high quality risk needs live-product evidence: the session must run a check on the running product (API/health read) and put it in `verification`; otherwise `set_waiting` hub, or the iMac delivers on the evidence (done for RT-1635).
- Deliver also needs `tests` or `no_tests_reason`, `attachment_ids` or `no_screenshot_reason`, `log_work`, and a task or `no_tasks_reason` (feature).
- Logs/consoles (e.g. Fly logs for RT-1181): the Fly token comes from the kit (`cloud_secrets`) and may be denied by the classifier; the iMac reads the logs and hands the finding over, or files `request_capability`.
