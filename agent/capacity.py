"""How much work the watcher may take on right now.

The subscription that runs every session has a weekly allowance and a five-hour one. Spending the week's share
in two days leaves nothing for an urgent request on day five, so work is admitted against a pace line (the share
of the week that has passed) with a ceiling per priority: the less pressing a request, the earlier it waits.
Urgent work keeps a reserve nobody else may use. See docs/adr/0008.

Everything here is a pure function of its arguments; the watcher supplies the clock, the files and the sessions.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

WEEK = 7 * 86400
FIVE_HOURS = 5 * 3600
# What a session costs to keep open, by how hard its request is (see TIERS in rt_watcher).
UNITS = {"simple": 1, "standard": 2, "hard": 3}
# Units the machine and the allowance carry at once when the week is on pace (about ten standard sessions; owner doubled it 2026-11-18).
MAX_UNITS = float(os.environ.get("RT_WATCH_MAX_UNITS", "20"))
# Units only urgent work may use, so an urgent request never queues behind routine ones.
URGENT_RESERVE = float(os.environ.get("RT_WATCH_URGENT_RESERVE", "3"))
# Units the whole machine carries before it chokes (iMac i9-10850K, 20 threads, 64 GB: ~19 sessions with builds).
MACHINE_UNITS = float(os.environ.get("RT_WATCH_MACHINE_UNITS", "38"))
# Emergencies may go past the normal room but never past 65% of the machine, so it keeps headroom (owner 2026-11-19).
EMERGENCY_MAX_UNITS = float(os.environ.get("RT_WATCH_EMERGENCY_MAX_UNITS", str(round(MACHINE_UNITS * 0.65))))
# Subagents one session may run at once: normally, and while it handles an emergency (same 65% rule, machine-wide).
AGENTS_NORMAL, AGENTS_EMERGENCY = 6, 12
PRIORITY_ORDER = {"urgent": 0, "high": 1, "normal": 2, "low": 3}
# Share of the weekly allowance one unit is assumed to cost. Used only between two real readings.
UNIT_PCT = float(os.environ.get("RT_WATCH_UNIT_PCT", "1.5"))
# Owner 2026-11-20: work is no longer held back by the plan allowance (weekly/five-hour readings). Only the
# session room, the machine load and the emergency ceiling still limit intake. RT_WATCH_QUOTA_GATE=1 brings the
# allowance gate back (pace line, per-rank ceilings, five-hour narrowing).
QUOTA_GATE = os.environ.get("RT_WATCH_QUOTA_GATE", "") == "1"
# Weekly ceiling per rank (0 urgent .. 3 low): (hard cap in % used, allowed lead over the pace line in points).
CEILINGS = {0: (97.0, 100.0), 1: (92.0, 30.0), 2: (82.0, 15.0), 3: (70.0, 0.0)}
# Owner 2026-11-21: from this share of the weekly allowance on, the rest is rationed so it lasts until the reset. It
# holds whatever QUOTA_GATE and the pace-off file say: only emergencies (urgent, critical/blocker, "Gỡ chặn") open new
# sessions, open sessions finish begun high/urgent work, and even emergencies stop at a line that rises with the time
# left (RESERVE_AT with a full week left, RESERVE_TOP at the reset), so the last points are spread over the last days.
RESERVE_AT = float(os.environ.get("RT_WATCH_RESERVE_AT", "90"))
RESERVE_TOP = 98.0
# Below this much use nothing is held back: the first hours of a week must not block normal work.
FLOOR = 10.0


@dataclass(frozen=True)
class Limits:
    """One reading of the allowance, as Claude Code reported it to the status line."""

    at: float
    weekly: float
    five_hour: float | None
    weekly_reset: float | None
    five_reset: float | None


@dataclass(frozen=True)
class Capacity:
    weekly: float  # % of the week's allowance used (reading plus estimate since)
    pace: float  # % of the week that has passed
    five_hour: float | None  # None: no current reading
    estimated: bool  # True: part or all of `weekly` is the watcher's own estimate
    max_units: float
    used_units: float
    load: float  # load average per core
    pace_off: bool = False  # the owner lifted the pace line until the weekly reset (see pace_off_until)
    week_left: float = WEEK  # seconds until the weekly allowance resets


def _epoch(value: object) -> float | None:
    if isinstance(value, (int, float)):
        return float(value) / (1000 if value > 1e11 else 1)
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def read_limits(path: Path) -> Limits | None:
    """The last reading the status line saved; None when there is none or it cannot be read."""
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return None
    limits = data.get("rate_limits") or {}
    week, five = limits.get("seven_day") or {}, limits.get("five_hour") or {}
    at = _epoch(data.get("at"))
    if at is None or not isinstance(week.get("used_percentage"), (int, float)):
        return None
    used5 = five.get("used_percentage")
    return Limits(
        at=at,
        weekly=float(week["used_percentage"]),
        five_hour=float(used5) if isinstance(used5, (int, float)) else None,
        weekly_reset=_epoch(week.get("resets_at")),
        five_reset=_epoch(five.get("resets_at")),
    )


def pace_off_until(path: Path) -> float | None:
    """When the owner's lift of the pace line ends ({"until": epoch or ISO}); None when there is no lift."""
    try:
        return _epoch(json.loads(path.read_text()).get("until"))
    except (OSError, json.JSONDecodeError, AttributeError):
        return None


def _monday(now: float) -> float:
    local = datetime.fromtimestamp(now)
    start = (local - timedelta(days=local.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    return start.timestamp()


def assess(
    now: float,
    limits: Limits | None,
    ledger: list[dict],
    used_units: float,
    load: float,
    lifted_until: float | None = None,
) -> Capacity:
    """Where the week stands. `ledger` is what the watcher handed out: [{"at": epoch, "units": n}, ...]."""
    if limits and limits.weekly_reset:
        end = limits.weekly_reset
        rolled = now >= end
        while now >= end:
            end += WEEK
        start = end - WEEK
        base, since = (0.0, start) if rolled else (limits.weekly, limits.at)
    elif limits and now - limits.at < WEEK:
        start = _monday(now)
        base, since = (limits.weekly, limits.at) if limits.at >= start else (0.0, start)
    else:
        start = _monday(now)
        base, since = 0.0, start
    spent = sum(
        float(entry.get("units", 0)) for entry in ledger if entry.get("at", 0) > since
    )
    weekly = min(100.0, base + spent * UNIT_PCT)
    pace = max(0.0, min(100.0, (now - start) / WEEK * 100))
    five = None
    if limits and limits.five_hour is not None and now - limits.at < FIVE_HOURS:
        if limits.five_reset is None or now < limits.five_reset:
            five = limits.five_hour
    # Ahead of pace: keep fewer sessions open, down to 40% of the usual room at 24 points ahead.
    # The owner may lift the pace line until a set time (owner 2026-11-19): only the hard cap, the room and the machine
    # still hold work back.
    lifted = lifted_until is not None and now < lifted_until
    ahead = 0.0 if lifted or not QUOTA_GATE else max(0.0, weekly - pace)
    room = MAX_UNITS * max(0.4, 1 - ahead / 40)
    if load > 1.5:
        room /= 2  # the machine itself is saturated
    return Capacity(
        weekly=weekly,
        pace=pace,
        five_hour=five,
        estimated=spent > 0 or limits is None,
        max_units=round(room, 1),
        used_units=used_units,
        load=round(load, 2),
        pace_off=lifted,
        week_left=max(0.0, start + WEEK - now),
    )


def admit(cap: Capacity, rank: int, units: float, new_session: bool, imac_only: bool = False) -> str:
    """ "" when the work may go ahead now, else the reason it waits (logged, and retried every round).

    imac_only: the request must be worked on this iMac ("bắt buộc iMac"). Nobody else can take it, so no quota rule
    (weekly reserve, pace ceiling, five-hour window) holds it back (owner 2026-11-22); only the machine's emergency
    ceiling still does, so the iMac keeps headroom.
    """
    rank = max(0, min(3, rank))
    if imac_only:
        if new_session and cap.used_units > 0 and cap.used_units + units > EMERGENCY_MAX_UNITS:
            return f"emergency ceiling {cap.used_units:g}+{units:g} units > {EMERGENCY_MAX_UNITS:g}"
        return ""
    reserve = _reserve(cap, rank, new_session)
    if reserve:
        return reserve
    hard, lead = CEILINGS[rank]
    # Pace lifted: every rank may go up to the urgent hard cap, so the last few percent still stay for emergencies.
    ceiling = CEILINGS[0][0] if cap.pace_off else min(hard, max(FLOOR, cap.pace + lead))
    if QUOTA_GATE and cap.weekly >= ceiling:
        return (
            f"weekly {cap.weekly:.0f}% >= ceiling {ceiling:.0f}% (pace {cap.pace:.0f}%)"
        )
    if QUOTA_GATE and cap.five_hour is not None:
        if cap.five_hour >= 90 and rank > 0:
            return f"five-hour {cap.five_hour:.0f}%: urgent only"
        if cap.five_hour >= 75 and rank > 1:
            return f"five-hour {cap.five_hour:.0f}%: high and urgent only"
    if new_session:
        room = cap.max_units - URGENT_RESERVE
        # One session is always allowed when nothing is open, however small the room. An emergency (rank 0: urgent,
        # or a critical/blocker bug the AI confirmed) is not held back by the normal room or load (ADR 0019), only by
        # the weekly ceiling above and the emergency ceiling: 65% of the machine (ADR 0033).
        if rank == 0 and cap.used_units > 0 and cap.used_units + units > EMERGENCY_MAX_UNITS:
            return f"emergency ceiling {cap.used_units:g}+{units:g} units > {EMERGENCY_MAX_UNITS:g}"
        if rank > 0 and cap.used_units > 0 and cap.used_units + units > room:
            return f"sessions {cap.used_units:g}+{units:g} units > room {room:g}"
        if cap.load > 2.5 and rank > 0:
            return f"machine load {cap.load:g} per core"
    return ""


def reserve_line(cap: Capacity) -> float:
    """Highest weekly use an emergency may still start at: RESERVE_AT a full week before the reset, RESERVE_TOP at it."""
    left = max(0.0, min(1.0, cap.week_left / WEEK))
    return RESERVE_TOP - (RESERVE_TOP - RESERVE_AT) * left


def _reserve(cap: Capacity, rank: int, new_session: bool) -> str:
    """Why the weekly reserve holds this work back ("" when it does not)."""
    if cap.weekly < RESERVE_AT:
        return ""
    used = f"weekly {cap.weekly:.0f}% >= reserve {RESERVE_AT:.0f}%"
    if rank > 1 or (rank == 1 and new_session):
        return f"{used}: emergencies only until the reset"
    line = reserve_line(cap)
    if new_session and cap.weekly >= line:
        return f"{used}: line {line:.1f}% for {cap.week_left / 3600:.0f}h left"
    return ""


def summary(cap: Capacity, deferred: int) -> str:
    """One line for the owner (shown with the watcher's check-in)."""
    parts = [
        f"tuần {'~' if cap.estimated else ''}{cap.weekly:.0f}% (nhịp {cap.pace:.0f}%{', bỏ nhịp' if cap.pace_off else ''})"
    ]
    if cap.weekly >= RESERVE_AT:
        parts.append(f"dự trữ: chỉ khẩn cấp/gỡ chặn, ngưỡng {reserve_line(cap):.0f}%")
    if cap.five_hour is not None:
        parts.append(f"5 giờ {cap.five_hour:.0f}%")
    parts.append(f"phiên {cap.used_units:g}/{cap.max_units:g}")
    if deferred:
        parts.append(f"hoãn {deferred}")
    return " · ".join(parts)


def rank_of(request: dict, kind: str) -> int:
    """0 urgent .. 3 low. Work already begun (continue, check) counts one step more pressing than a new start."""
    rank = PRIORITY_ORDER.get(request.get("priority"), 2)
    if request.get("severity") in ("critical", "blocker"):
        rank = 0
    if request.get("blocks_others") or request.get("unblocker"):
        rank = 0  # other work is parked on this one / marked "Gỡ chặn": first, whatever its priority (RT-0555, RT-0561)
    return rank if kind == "start" else max(0, rank - 1)


def units_of(request: dict, kind: str, tier: str) -> int:
    """What a session for this request weighs; follows the model worker_run picks."""
    if kind == "check":
        return UNITS["simple"]
    if tier in UNITS:
        return UNITS[tier]
    urgent = request.get("priority") in ("high", "urgent") or request.get("severity") in ("critical", "blocker")
    return UNITS["hard" if urgent else "standard"]


def emergency_text(request: dict) -> str:
    """Extra line for an emergency: the session may use the emergency subagent ceiling (ADR 0033)."""
    if rank_of(request, "start") != 0:
        return ""
    return (
        f"\nKHẨN CẤP: được dùng tới {AGENTS_EMERGENCY} subagent đồng thời trên toàn máy (bình thường "
        f"{AGENTS_NORMAL}) nếu thật cần để xử lý nhanh; trước khi vượt {AGENTS_NORMAL} kiểm uptime "
        f"(load < 14) và vm_stat (swap không tăng); xong sự cố quay về {AGENTS_NORMAL}."
    )
