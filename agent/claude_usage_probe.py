"""Reads the signed-in account's limits from `claude -p /usage` when the status line has not written them (RT-0678).

The status line saves ~/.claude/rate-limits.json only while a terminal Claude Code session runs; an editor session or
a machine that sits idle leaves a stale file, so the hub measured the account from its cloud sessions alone. `/usage`
is a local command (no model call) and prints the real windows with their reset times in the account's own zone.
"""

from __future__ import annotations

import re
import subprocess
from datetime import datetime
from typing import Callable, Optional
from zoneinfo import ZoneInfo

import capacity

PROBE_TIMEOUT = 90
_WINDOW = re.compile(
    r"^(?P<name>Current session|Current week \(all models\)):\s*(?P<pct>\d+(?:\.\d+)?)% used\s*·\s*resets\s+"
    r"(?P<mon>[A-Z][a-z]{2})\s+(?P<day>\d{1,2})\s+at\s+(?P<hour>\d{1,2})(?::(?P<min>\d{2}))?(?P<ampm>am|pm)\s+\((?P<zone>[^)]+)\)",
    re.M,
)
_MONTHS = {m: i for i, m in enumerate(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], 1)}


def _epoch(match: re.Match, now: float) -> Optional[float]:
    try:
        zone = ZoneInfo(match["zone"])
        hour = int(match["hour"]) % 12 + (12 if match["ampm"] == "pm" else 0)
        year = datetime.fromtimestamp(now, zone).year
        when = datetime(year, _MONTHS[match["mon"]], int(match["day"]), hour, int(match["min"] or 0), tzinfo=zone)
        if when.timestamp() < now - 86400 * 30:  # a reset in January read in December
            when = when.replace(year=year + 1)
        return when.timestamp()
    except (KeyError, ValueError, OverflowError):
        return None


def parse(text: str, now: float) -> Optional[capacity.Limits]:
    """The 5-hour and weekly windows from the `/usage` text; None without the weekly one."""
    found = {m["name"]: m for m in _WINDOW.finditer(text)}
    week = found.get("Current week (all models)")
    if week is None:
        return None
    five = found.get("Current session")
    return capacity.Limits(
        at=now,
        weekly=float(week["pct"]),
        five_hour=float(five["pct"]) if five else None,
        weekly_reset=_epoch(week, now),
        five_reset=_epoch(five, now) if five else None,
    )


def probe(now: float, run: Callable[..., subprocess.CompletedProcess] = subprocess.run) -> Optional[capacity.Limits]:
    """Runs `claude -p /usage`; None when it fails, times out or prints no weekly window."""
    try:
        done = run(["claude", "-p", "/usage"], capture_output=True, text=True, timeout=PROBE_TIMEOUT, cwd="/tmp")
    except (OSError, subprocess.TimeoutExpired):
        return None
    return parse(done.stdout, now) if done.returncode == 0 else None
