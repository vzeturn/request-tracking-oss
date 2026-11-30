"""Ending idle Claude Code sessions for good.

A remote-control session answers SIGTERM by leaving the session registry, but its process can keep running: it then
drops out of `claude agents`, so the watcher never sees it again and it stays open on the phone for hours. Two guards:
`terminate` waits for the process to exit and escalates to SIGKILL, and `sweep` finds sessions the watcher started that
are no longer registered and ends them once they have used no CPU for the idle window.
"""

from __future__ import annotations

import os
import signal
import subprocess
import time
from pathlib import Path
from typing import Callable

SESSIONS_DIR = Path.home() / ".claude" / "sessions"
# A session busy with work burns well over this much CPU in the idle window; an idle one only heartbeats.
IDLE_CPU_SECONDS = 5.0


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def terminate(pid: int, grace: float = 15.0) -> str:
    """SIGTERM, then SIGKILL if the process is still there after `grace` seconds. Returns how it ended."""
    os.kill(pid, signal.SIGTERM)
    deadline = time.time() + grace
    while time.time() < deadline:
        if not alive(pid):
            return "sigterm"
        time.sleep(0.5)
    os.kill(pid, signal.SIGKILL)
    return "sigkill"


def _cpu_seconds(text: str) -> float:
    """ps TIME ("1:04.66", "1:02:03.10" or "2-01:02:03") as seconds."""
    days = 0
    if "-" in text:
        day_text, text = text.split("-", 1)
        days = int(day_text)
    total = 0.0
    for part in text.split(":"):
        total = total * 60 + float(part)
    return days * 86400 + total


def watcher_sessions() -> list[dict]:
    """Claude processes started by the watcher (their parent is a `--pty-run` wrapper)."""
    out = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,etime=,time=,command="],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    ).stdout
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 4)
        if len(parts) == 5:
            rows.append(
                {
                    "pid": int(parts[0]),
                    "ppid": int(parts[1]),
                    "age": _cpu_seconds(parts[2]),
                    "cpu": _cpu_seconds(parts[3]),
                    "command": parts[4],
                }
            )
    wrappers = {
        row["pid"] for row in rows if "rt_watcher.py --pty-run" in row["command"]
    }
    return [
        row
        for row in rows
        if row["ppid"] in wrappers
        and "claude" in row["command"].split(" ", 1)[0].lower()
    ]


cpu_seen: dict[int, tuple[float, float]] = {}


def sweep(
    idle_after: float, log: Callable[..., None], now: float | None = None
) -> None:
    """Ends watcher-started sessions that left the registry and have been idle (by CPU) for `idle_after` seconds."""
    now = time.time() if now is None else now
    found = watcher_sessions()
    for gone in set(cpu_seen) - {row["pid"] for row in found}:
        del cpu_seen[gone]
    for row in found:
        pid = row["pid"]
        if (SESSIONS_DIR / f"{pid}.json").exists() or row["age"] < idle_after:
            cpu_seen.pop(
                pid, None
            )  # registered: `claude agents` reports it and the normal reaper handles it
            continue
        since, cpu = cpu_seen.setdefault(pid, (now, row["cpu"]))
        if row["cpu"] - cpu > IDLE_CPU_SECONDS:
            cpu_seen[pid] = (now, row["cpu"])  # still working: restart the idle clock
            continue
        if now - since < idle_after:
            continue
        try:
            how = terminate(pid)
        except OSError as error:
            log("stray_stop_failed", pid=pid, error=str(error))
            continue
        cpu_seen.pop(pid, None)
        name = (
            row["command"].split("--name ", 1)[-1].split(" --", 1)[0]
            if "--name " in row["command"]
            else ""
        )
        log(
            "stray_stopped",
            pid=pid,
            session=name,
            idle_minutes=round((now - since) / 60),
            how=how,
        )
