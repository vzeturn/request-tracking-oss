---
name: claude-code-reference
description: Use when a task touches Claude Code itself (hooks, settings.json, skills, subagents, MCP, routines, Code Mode, Agent SDK, permissions, model ids). Look the answer up instead of guessing from memory; the docs change often.
---

# Claude Code reference (lookup-first)

Do not answer Claude Code questions from memory. Look up, then act.

## Where to look (cheapest first)
1. Agent `claude-code-guide` (Claude Code CLI, hooks, slash commands, MCP, settings, Agent SDK, Claude API). Ask it one precise question; it reads the official docs.
2. mcp context7 (`resolve-library-id` then `query-docs`) for SDK/library syntax.
3. Official docs pages via WebFetch (code.claude.com/docs, docs.claude.com) only when 1 and 2 are not enough.

## Our own facts (check the file, they change)
- iMac workers run Code Mode, no Remote Control (RT-1074); switch `RT_WATCH_CODE_MODE=0` in agent/worker_launch.py env. Cloud runs Code Mode in a nested claude session behind runtime setting `cloud_code_mode` (MCP `set_cloud_code_mode`, default off, expires; RT-1076).
- iMac takes hard RTs too: `RT_WATCH_IMAC_TAKES_HARD` (default 1) in agent/rt_watcher.py.
- Tunable policy is a runtime setting with default and expiry, not hardcode (memory: config-not-hardcode).
- Subagents never push, merge or deploy; main does. Model ids: claude-fable-5-2, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5.
- Settings or hooks change: use the `update-config` skill; do not hand-edit settings.json blindly.

## Rules
- Quote the doc URL or the tool result when a behaviour matters for a decision.
- If the lookup contradicts this file, trust the lookup and fix this file in the same change.
- Keep this file under 60 lines; it is loaded only on a topic match, so it must stay small.
