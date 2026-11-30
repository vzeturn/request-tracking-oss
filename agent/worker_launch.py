"""How the watcher starts a worker session: command line, environment and the one-time prompts it answers (RT-1074).

Workers run as plain interactive sessions on a pseudo-terminal, without Remote Control (owner 2026-11-24: not
needed). That makes them eligible for Code Mode, where Claude writes JavaScript that makes several tool calls in
one step instead of one model turn per call. Code Mode is on unless RT_WATCH_CODE_MODE=0.
"""

from __future__ import annotations

import os
import re

import isolation

CODE_MODE_ENV = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"
# Markers a session inherits when it is started from inside another Claude Code session. A worker is a session of
# its own: with these set it saves no transcript and Code Mode never offers itself.
INHERITED = (
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
)
ANSI = re.compile(rb"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b.|\s")

TRUST_REPLY = b"\x1b[A\r"  # the default choice is "No, exit": move up to "Yes, I trust this folder"
CODE_MODE_REPLY = b"\x1b[B\r"  # the default choice is "No, start without it": move down to "Yes, turn on Code Mode"


def code_mode_on(environ: dict[str, str]) -> bool:
    return environ.get("RT_WATCH_CODE_MODE", "1") != "0"


def worker_argv(
    claude: str, name: str, model: str, effort: str, text: str
) -> list[str]:
    """The session command: named so `claude agents` lists it under its request, no --remote-control."""
    return [claude, "--name", name, "--model", model, "--effort", effort, text]


def f6_on(environ: dict[str, str]) -> bool:
    """Orca F6 isolation, default off (mirrors the hub setting orca_f6_enabled)."""
    return environ.get("RT_WATCH_ORCA_F6", "0") == "1"


def worker_env(
    environ: dict[str, str], request_id: int | None = None
) -> dict[str, str]:
    env = {k: v for k, v in environ.items() if k not in INHERITED}
    env[CODE_MODE_ENV] = "1" if code_mode_on(environ) else "0"
    if request_id is not None and f6_on(environ):
        slot = isolation.allocate(request_id)
        env["RT_PORT_BASE"] = str(slot["port_base"])
        env["RT_SCRATCH_DB"] = slot["db_name"]
    return env


def prompt_reply(screen: bytes, answered: set[str]) -> bytes | None:
    """Keys for a one-time start-up prompt on the screen tail, once per prompt; None when nothing to answer."""
    flat = ANSI.sub(b"", screen).lower()
    if "trust" not in answered and b"trust" in flat and b"confirm" in flat:
        answered.add("trust")
        return TRUST_REPLY
    if "code_mode" not in answered and b"turnoncodemode" in flat:
        answered.add("code_mode")
        return CODE_MODE_REPLY
    return None
