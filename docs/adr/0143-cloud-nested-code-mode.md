# ADR 0143: Nested Code Mode session in the cloud lane (RT-1076)

- Status: withdrawn (2026-11-26, RT-1301, ADR 0147): never proven in a real cloud session; the code was removed. Kept as a record.

## Context
Code Mode (the REPL tool, `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) only runs in an interactive terminal session. iMac workers
use it since RT-1074 (`agent/worker_launch.py`). Cloud routines drive `lead.sh` from the non-interactive Bash tool, so they
never had it. Owner (2026-11-25): inside the cloud session, install the Claude Code CLI and run a nested `claude` under a pty
with Code Mode on, and let that session work the RT batch. Whether it pays must be measured (`agent/code_mode_ab.py`).

## Decision
- **Runtime setting, off by default.** `cloud_code_mode` holds JSON `{share, until, timeout_minutes, idle_minutes, model,
  effort, permission_mode}` (`src/services/cloudCodeMode.ts`). Empty, unreadable, expired or `share <= 0` means off.
  MCP `set_cloud_code_mode`: owner or `agent:imac` writes (hours 1-168, default 24; `off: true` clears), anyone reads.
  Ranges: timeout 10-180 min (default 90), idle 3-60 min (default 15); `plan` is not an allowed permission mode.
- **Dispatch.** The `batch`/`work` answer carries `code_mode` while the setting is on; nothing else changes.
- **lead.sh** (`nested_code_mode`): fetches `cloud_code_mode`, `nested_session`, `worker_launch`, `code_mode_ab` from
  `$HUB/cloud/py/` (web build asset plugin, one source in `agent/`), copies the answer to a private run dir (0700/0600,
  it carries the passes), writes the classic instruction as `task.txt` and runs `cloud_code_mode.py start`. Any miss falls
  back to the classic NEXT line unchanged.
- **start**: arm = `code_mode` when sha256(batch id) maps below `share`, else `classic`; CLI present, else `npm i -g
  @anthropic-ai/claude-code`, else the native install script; `claude auth status` (only the method name is kept); then a
  detached runner in its own session. CLI missing or logged out: `FALLBACK`, the outer session works the batch itself.
- **runner** (`nested_session.drive`): `pty.fork` + exec; strips the nested-session markers and `RT_DISPATCH_TOKEN`; Code
  Mode env 1 or 0 by arm; `IS_SANDBOX=1` only for root with bypassPermissions. Answers the worker_launch prompts, the bypass
  warning and the theme picker; stops on a login screen, on idle, on the total timeout; the nested session touches a done
  marker as its last step and the runner sends `/exit`.
- **A/B.** Both arms run nested with the same harness, so they differ only in Code Mode. The first prompt line is the label
  `[rt-ab arm=<arm> batch=<id> requests=RT-x,...]`; `code_mode_ab.py` trusts the label before its REPL guess and reads runner
  records with `--records`.
- **Usage.** From the nested transcript by session id (`code_mode_ab.read_session`): one record in `$STATE_DIR/ab-runs.jsonl`
  and an internal comment on each request through its own pass; `ai_usage_push --cloud` already pushes the transcript.
- **wait.** The outer session polls in Bash calls under 600 s. Finished: check each request, then run lead.sh. Stopped or lost
  (runner gone, or past timeout + 10 min): the fallback NEXT tells the outer session to finish the batch (get_request first).
- **Secrets.** Pass tokens and Access secrets never reach stdout; screen tails and errors are redacted (pass values,
  `sk-ant-`, `Bearer` shapes). The auth check keeps the method name only.

## Consequences
- Off costs one JSON field check; turning it on is one MCP call with an expiry, turning it off is `off: true` or letting it lapse.
- Unit tests cover config, arm, env, argv, auth parsing, the pty driver against a fake CLI, the runner, wait lines and an
  end-to-end start/wait on a real pty (`agent/test_cloud_code_mode.py`, `agent/test_nested_session.py`).
- Not verified outside a cloud session: the detached runner surviving between the outer Bash calls; nested auth after the
  markers are stripped and the real `claude auth status` output; bypassPermissions as root; Code Mode on the cloud CLI build;
  the exact first-run prompt texts; npm/native install through the proxy; the transcript path for `--session-id`; whether the
  TUI repaints while idle (idle detection); `idle_minutes` against the hub's `batch_silent_minutes`; a pass still valid at
  the end of a long run. First cloud run: `share` 0.5, a few hours, watch `ab-runs.jsonl` and the internal comments.
- Follow-up: a hub report that aggregates the A/B comments across sessions.
