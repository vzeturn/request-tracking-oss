# 0151. context-mode and Graphify trial (RT-1120): not adopted globally

Date: 2026-11-27. Status: accepted.

## Context
RT-1120 trialled mksglu/context-mode 2.2.4 (ELv2) and Graphify graphifyy 0.9.121 (Apache-2.0) on this iMac against a copy of SEA-PMS
(13,151 tracked files, 401 MB) to see whether they cut token use. Both ran in an isolated scratch directory with HOME redirected: no global hooks,
no ~/.claude changes, no plugin install, no network egress of repo contents (Graphify code mapping is local tree-sitter; context-mode runs a local MCP server).
Tokens are estimated as bytes / 4 (the tools' own convention). This is the size of what would enter the context, not a billed live A/B session.

## Measurements (tokens = bytes / 4)
| Task | Baseline (naive) | Baseline (disciplined: rg -l, head, awk) | context-mode | Graphify |
|---|---|---|---|---|
| T1 where is void of a folio line implemented | 116,014 (rg -i void 447 KB + read 2 files) | 4,501 (rg -l + read 2 files) | 3,825 (ctx_batch) | 268 (explain symbol, structure only) / 1,631 (NL query, wrong start nodes) |
| T2 who calls resolveRoute | 831 (rg) / 2,626 with context | 831 | 855 (no gain, output under threshold) | 206 (explain) |
| T3 digest git log --stat -300 and CHANGELOG (650 KB) | 95,865 + 162,624 | 71 (awk) + 6,779 (rg head) | 1,058 preview (not an answer) + 1,063 (index + search) | not applicable |

Fixed costs: context-mode tool schemas 7,496 B (~1,900 tokens per session unless deferred), SessionStart hook ~50 tokens, about 200 ms per hook call.
Graphify: first build 11 min CPU, 1.9 GB RSS, 90,982 nodes, graph.json 138 MB, GRAPH_REPORT.md 272 KB (~68k tokens, unreadable whole);
rebuild after a one-line change 131 s; natural-language query started from the wrong nodes (FOLIO, Line); a seed with the exact symbol is needed.

## Decision
Do not adopt either tool globally or in watcher workers.
- Most of the saving is against a naive baseline. Against disciplined use (Code Mode REPL with preview(), rg | head, awk) the gain is about zero.
- Code Mode sessions already keep tool output out of context; context-mode hooks do not match the REPL tool, so they would sit idle there.
- Graphify gives a real 4x cut for symbol-level callers, but the LSP tool gives the same for free, and its build cost (11 min, 1.9 GB) and 2-minute rebuilds make a post-commit hook unusable on a repo this size.
  graphify install writes a skill and CLAUDE.md into ~/.claude and its strict mode denies Read: that conflicts with the no-global-edits rule.
- ELv2 allows internal use; it only reserves hosted-service resale and circumventing the license key. No license blocker. Do not use the paid Gateway (it routes requests through a third party).

## Compatibility notes (read, not modified)
agent/worker_launch.py starts workers as plain `claude --name --model --effort <text>`, so any globally installed plugin loads in every worker.
context-mode adds PreToolUse/PostToolUse hooks on Bash, Read, Grep, Write, Edit and mcp__* next to ~/.claude/hooks/guard.py and redact-output.py; the hooks coexist but add latency per call.
lead.sh parses transcripts for classifier denials; neither tool changes the transcript format (not exercised live).

## Revisit if
A non-Code-Mode workflow must read multi-hundred-KB logs or changelogs repeatedly: enable context-mode per repo through .mcp.json only (ctx_index + ctx_search cut a 650 KB read to about 1 KB).
