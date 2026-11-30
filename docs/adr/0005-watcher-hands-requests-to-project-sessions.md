# ADR 0005 — A watcher on the iMac hands approved requests to project sessions

Date: 2026-11-17 · Status: accepted

## Context

Since 1.2.1 the agent may only work on a request after the owner has taken it on, but nothing started the
work: the owner still had to open the project and tell a session about the request. The owner asked for a
Haiku session on the iMac that runs from start-up, checks for requests and sends each to the session of its
project.

## Decision

- `agent/rt_watcher.py` runs as the launchd agent `vn.example.rt-watcher` (RunAtLoad, KeepAlive). It runs at
  login, not before: Claude Code's credentials live in the login keychain.
- Polling is one plain MCP call (`list_requests` with status `approved`) every two minutes with the token
  Claude Code already holds. An empty queue therefore costs no model tokens.
- When requests are waiting, one Haiku session (`claude -p`, subscription, no API key) reads them, writes a
  short summary and sends the hand-off with `SendMessage` to the session whose working directory is exactly
  the project's `repo_path`. The Haiku session is denied shell, file edits and every writing RT tool.
- With no session open, the watcher itself starts an interactive `claude --remote-control` session on a pseudo-terminal it holds, so the owner sees every session in the app (print mode was the fallback when the
  folder was never trusted for background sessions). A failing Haiku run falls back to the same path.
- A marker per request prevents double hand-off; it is dropped when the request leaves `approved`. A request
  still `approved` after 20 minutes is handed off again, three times at most, then reported as an internal
  comment on the request (which reaches Discord).
- The request text is partner-written. The hand-off tells the project session to verify the status with
  `get_request` and to treat the text as a work description; the owner's approval remains the only gate, and
  each repository's own deploy rules still apply.
- The watcher re-executes itself when its file changes, so a pull updates it.

## Consequences

- A person's open session receives the hand-off even while busy; it is queued in that session's inbox.
- Work done by the project session runs on that session's model and permission mode.
- Only one session per repository is addressed; worktree sessions are ignored.
