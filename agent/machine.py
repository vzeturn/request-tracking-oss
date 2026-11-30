"""Keeps the worker Mac lean: hung leftovers stopped, health watched, deep clean-up scheduled (RT-0160, ADR 0025).

Every watcher round `tick` looks at the process table once. A developer tool (log tail, dev server, test runner,
headless browser, build server...) whose Claude session is gone gets re-parented to launchd; once such an orphan has
used no CPU for half an hour it is stopped. Jobs of a live session are never touched: their parent is still alive.
Every few hours, or sooner when the disk runs low or memory is under pressure, `cleanup.py --deep` runs in a niced
child process so the round is never held up by a slow clean-up.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

import stray

Log = Callable[..., None]

ORPHAN_IDLE_AFTER = float(os.environ.get("RT_WATCH_ORPHAN_AFTER", "1800"))
ORPHAN_IDLE_CPU = (
    3.0  # CPU seconds an orphan may use in the window and still count as idle
)
DEEP_EVERY = float(os.environ.get("RT_WATCH_DEEP_EVERY", str(6 * 3600)))
DEEP_URGENT_EVERY = 1800.0  # under pressure the deep clean-up may run this often
LOW_DISK_GB = 40.0
HOG_RSS_GB = 8.0
STATE_FILE = (
    Path.home() / "Library" / "Application Support" / "rt-watcher" / "housekeeping.json"
)
SESSIONS_DIR = Path.home() / ".claude" / "sessions"
CLEANUP = Path(__file__).resolve().with_name("cleanup.py")

# Leftovers worth stopping once orphaned and idle. Matched against the full command line.
DEV_TOOLS = re.compile(
    "|".join(
        [
            r"\bwrangler(\.js)? (tail|dev|pages dev)\b",
            r"/workerd\b",
            r"\besbuild --service\b",
            r"\bvitest\b",
            r"\bplaywright\b",
            r"chrome-headless-shell|Google Chrome for Testing|Chromium\.app|--headless\b",
            r"next-server|\bnext (dev|start)\b|next/dist/server",
            r"\bvite\b",
            r"^/usr/bin/log stream\b",
            r"\bfly(ctl)? logs\b",
            r"^tail -[fF]\b",
            r"^sleep \d",
            r"^caffeinate\b",
            r"\bdotnet (test|watch|run)\b|\btesthost\b|MSBuild\.dll.*nodeReuse|VBCSCompiler",
            r"/go-build\d+/",
            r"\btempl generate --watch\b",
            r"\bpnpm (dev|exec|run|test)\b|\bnpm (exec|run)\b|\bnpx\b",
            r"pre-push-gate",
            r"\bsqlcmd\b",
            r"-m http\.server\b",
        ]
    )
)
# Never stopped here: the watcher itself, Claude sessions (stray.py owns those), daemons meant to outlive a session.
NEVER = re.compile(
    r"rt_watcher\.py|cleanup\.py|\bfly(ctl)? agent\b|roslyn-language-server|LanguageServer|"
    r"/\.local/bin/claude\b|native-binary/claude\b|^/System/|^/usr/libexec/"
)


def processes() -> list[dict]:
    out = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,uid=,etime=,time=,rss=,command="],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    ).stdout
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 6)
        if len(parts) == 7:
            rows.append(
                {
                    "pid": int(parts[0]),
                    "ppid": int(parts[1]),
                    "uid": int(parts[2]),
                    "age": stray._cpu_seconds(parts[3]),
                    "cpu": stray._cpu_seconds(parts[4]),
                    "rss": int(parts[5]) * 1024,
                    "command": parts[6],
                }
            )
    return rows


def orphans(rows: list[dict], uid: int) -> list[dict]:
    """Our own developer-tool processes whose parent has gone (re-parented to launchd)."""
    return [
        row
        for row in rows
        if row["ppid"] == 1
        and row["uid"] == uid
        and DEV_TOOLS.search(row["command"])
        and not NEVER.search(row["command"])
    ]


def short(command: str) -> str:
    """Program name and first arguments only: command lines can carry tokens."""
    parts = command.split()
    return " ".join([Path(parts[0]).name, *parts[1:3]])[:100] if parts else ""


orphan_seen: dict[int, tuple[float, float]] = {}


def sweep_orphans(log: Log, rows: list[dict], now: float) -> None:
    found = orphans(rows, os.getuid())
    for gone in set(orphan_seen) - {row["pid"] for row in found}:
        del orphan_seen[gone]
    for row in found:
        pid = row["pid"]
        since, cpu = orphan_seen.setdefault(pid, (now, row["cpu"]))
        if row["cpu"] - cpu > ORPHAN_IDLE_CPU:
            orphan_seen[pid] = (
                now,
                row["cpu"],
            )  # it is doing something: restart the idle clock
            continue
        if now - since < ORPHAN_IDLE_AFTER:
            continue
        try:
            how = stray.terminate(pid, grace=10.0)
        except OSError as error:
            log(
                "orphan_stop_failed",
                pid=pid,
                command=short(row["command"]),
                error=str(error),
            )
            continue
        orphan_seen.pop(pid, None)
        log(
            "orphan_stopped",
            pid=pid,
            command=short(row["command"]),
            rss_mb=round(row["rss"] / 2**20),
            idle_minutes=round((now - since) / 60),
            how=how,
        )


def _sysctl(name: str) -> str:
    return subprocess.run(
        ["sysctl", "-n", name], capture_output=True, text=True, timeout=10
    ).stdout.strip()


def health(rows: list[dict]) -> dict:
    """Disk, memory and load at a glance, plus any single process holding a lot of memory."""
    disk = os.statvfs(str(Path.home()))
    swap = re.search(r"used = ([\d.]+)M", _sysctl("vm.swapusage"))
    pressure = _sysctl("kern.memorystatus_vm_pressure_level")
    uid = os.getuid()
    hogs = sorted(
        (row for row in rows if row["uid"] == uid and row["rss"] >= HOG_RSS_GB * 2**30),
        key=lambda row: -row["rss"],
    )
    return {
        "free_gb": round(disk.f_bavail * disk.f_frsize / 1e9, 1),
        "swap_gb": round(float(swap.group(1)) / 1024, 1) if swap else 0.0,
        "pressure": int(pressure)
        if pressure.isdigit()
        else 0,  # 1 normal, 2 warning, 4 critical
        "load": round(os.getloadavg()[0], 1),
        "hogs": [
            {
                "pid": r["pid"],
                "name": short(r["command"]),
                "rss_gb": round(r["rss"] / 2**30, 1),
            }
            for r in hogs[:3]
        ],
    }


def strained(h: dict) -> bool:
    return h["free_gb"] < LOW_DISK_GB or h["pressure"] >= 2


def live_cwds() -> list[Path]:
    """Folders where a Claude Code session is running now: their resources are in use."""
    cwds = []
    for path in SESSIONS_DIR.glob("*.json"):
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if (
            isinstance(data.get("pid"), int)
            and stray.alive(data["pid"])
            and data.get("cwd")
        ):
            cwds.append(Path(data["cwd"]).resolve())
    return cwds


def in_use(path: Path, cwds: list[Path]) -> bool:
    path = path.resolve()
    home = Path.home().resolve()
    cwds = [
        cwd for cwd in cwds if cwd != home and cwd not in home.parents
    ]  # a session at ~ says nothing about a repo
    return any(
        cwd == path or path in cwd.parents or cwd in path.parents for cwd in cwds
    )


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE_FILE)


deep_child: subprocess.Popen | None = None


def deep_due(state: dict, h: dict, now: float) -> str | None:
    """Why the deep clean-up should run now, or None."""
    since = now - float(state.get("last_deep", 0))
    if since >= DEEP_EVERY:
        return "schedule"
    if since >= DEEP_URGENT_EVERY and strained(h):
        return "low_disk" if h["free_gb"] < LOW_DISK_GB else "memory_pressure"
    return None


def start_deep(log: Log, reason: str, now: float) -> None:
    global deep_child
    if deep_child is not None and deep_child.poll() is None:
        return  # the last one is still working
    # Output goes to the watcher's own log; nice keeps it out of the way of sessions at work.
    deep_child = subprocess.Popen(
        ["nice", "-n", "15", sys.executable, str(CLEANUP), "--deep"],
        start_new_session=True,
    )
    state = load_state()
    state["last_deep"] = now
    save_state(state)
    log("housekeeping_started", reason=reason, pid=deep_child.pid)


def tick(log: Log, now: float | None = None) -> None:
    """One look per watcher round: stop idle orphans, log strain, start the deep clean-up when due."""
    now = time.time() if now is None else now
    if deep_child is not None:
        deep_child.poll()  # collect it once finished, no zombie
    rows = processes()
    sweep_orphans(log, rows, now)
    h = health(rows)
    state = load_state()
    if (
        strained(h)
        and now - float(state.get("last_strain_log", 0)) >= DEEP_URGENT_EVERY
    ):
        state["last_strain_log"] = now
        save_state(state)
        log("machine_strained", **h)
    reason = deep_due(state, h, now)
    if reason:
        start_deep(log, reason, now)
