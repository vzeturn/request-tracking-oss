"""Logs the owner's working time on each finished request as labor (RT-0160, ADR 0034).

Sessions never guess hours. The watcher measures them from Claude Code transcripts the way the retired SR Cost Calculator
did (srcost/transcripts.py): every prompt the owner typed counts the wait since the previous event, clamped to
1-10 minutes; messages from watchers, other sessions, harness notices and subagents count nothing.

A prompt belongs to the request the session works on next: the first request it touches before the owner's next
prompt, otherwise the last one it touched. It counts only when its working directory lies inside that request's
project checkout, the same roots the calculator measures, so a project's logged labor never exceeds its measured
attended time. The calculator then bills measured minus logged, so nothing is paid twice.

Once a request is accepted, the watcher logs what was measured minus labor already logged on it for that month
(hourly, so later follow-ups are added too). Closed months are left alone.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Optional

EVERY_SECONDS = 3600
PROMPT_MIN, PROMPT_MAX = 60.0, 600.0
MIN_HOURS = 0.05  # smaller remainders wait for more time to add up
TRANSCRIPTS = Path(
    os.environ.get("RT_WATCH_TRANSCRIPTS", str(Path.home() / ".claude" / "projects"))
)
MARK = "đo từ phiên làm việc trên máy"

# Same list the retired srcost/transcripts.py used: user turns that the owner did not type.
AUTOMATED_PREFIXES = (
    "<task-notification",
    "<system-reminder",
    "<local-command",
    "<cross-session-message",
    "<agent-message",
    "<artifact-content",
    "<asynchronous",
    "[rt-watcher]",
    "[SYSTEM NOTIFICATION",
    "[Workflow harness",
    "This session is being continued",
    "Another Claude session",
    "The coordinator sent",
)
WATCHER_REF = re.compile(r"\[rt-watcher\][^\n]{0,80}?RT-(\d{3,})")
HELPER_REF = re.compile(
    r"call\(\s*['\"][a-z_]+['\"]\s*,\s*\{\s*['\"](?:id|request_id)['\"]\s*:\s*['\"]?(?:RT-)?(\d+)"
)
CODE = re.compile(r"^RT-(\d+)$")


def _text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "")
            for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        )
    return ""


def is_owner_prompt(entry: dict) -> bool:
    if entry.get("type") != "user" or entry.get("isMeta") or entry.get("isSidechain"):
        return False
    if entry.get("entrypoint") == "sdk-cli" or entry.get("promptSource") == "system":
        return False
    origin = entry.get("origin")
    if isinstance(origin, dict) and origin.get("kind") not in (None, "human"):
        return False
    content = entry.get("message", {}).get("content")
    if isinstance(content, list):
        kinds = {b.get("type") for b in content if isinstance(b, dict)}
        if "tool_result" in kinds or "text" not in kinds:
            return False
    elif not isinstance(content, str):
        return False
    return not _text(content).lstrip().startswith(AUTOMATED_PREFIXES)


def _request_id(value: object) -> Optional[int]:
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        match = CODE.match(value.strip()) or (re.match(r"^(\d+)$", value.strip()))
        return int(match.group(1)) if match else None
    return None


def refs(entry: dict) -> list[int]:
    """Requests this event works on: Request Tracking tool calls, scripted MCP calls and watcher hand-offs."""
    found: list[int] = []
    content = entry.get("message", {}).get("content")
    if entry.get("type") == "assistant" and isinstance(content, list):
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            args = block.get("input") or {}
            if "rt__" in (block.get("name") or ""):
                rid = _request_id(args.get("id", args.get("request_id")))
                if rid is not None:
                    found.append(rid)
            elif isinstance(args.get("command"), str):
                found += [int(m) for m in HELPER_REF.findall(args["command"])]
    elif entry.get("type") == "user":
        found += [int(m) for m in WATCHER_REF.findall(_text(content))]
    return found


def scan(lines: Iterable[str]) -> list[tuple[str, str, float, int]]:
    """(timestamp, cwd, seconds, request id) for each owner prompt of one transcript that maps to a request."""
    prompts: list[list] = []  # [stamp, cwd, seconds, next ref or None, last ref before]
    previous: Optional[datetime] = None
    last_ref: Optional[int] = None
    for line in lines:
        if '"timestamp"' not in line:
            continue
        try:
            entry = json.loads(line)
            stamp = datetime.fromisoformat(entry["timestamp"].replace("Z", "+00:00"))
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if is_owner_prompt(entry):
            waited = (stamp - previous).total_seconds() if previous else PROMPT_MIN
            prompts.append(
                [
                    entry["timestamp"],
                    entry.get("cwd") or "",
                    min(max(waited, PROMPT_MIN), PROMPT_MAX),
                    None,
                    last_ref,
                ]
            )
        previous = stamp
        for rid in refs(entry):
            if prompts and prompts[-1][3] is None:
                prompts[-1][3] = rid
            last_ref = rid
    return [
        (p[0], p[1], p[2], p[3] if p[3] is not None else p[4])
        for p in prompts
        if (p[3] or p[4]) is not None
    ]


def _inside(cwd: str, root: Path) -> bool:
    base = os.path.normpath(str(root))
    return bool(cwd) and (cwd == base or cwd.startswith(base + os.sep))


def measured(
    files: Iterable[Path], cache: dict, roots: dict[int, Path], tz: timezone
) -> dict[tuple[int, str], float]:
    """Hours per (request id, YYYY-MM). `roots` maps request id to its project checkout; `cache` holds per-file scans."""
    totals: dict[tuple[int, str], float] = {}
    for path in files:
        stat = path.stat()
        key = str(path)
        sig = [stat.st_mtime, stat.st_size]
        if cache.get(key, {}).get("sig") != sig:
            with open(path, encoding="utf-8", errors="replace") as handle:
                cache[key] = {"sig": sig, "prompts": scan(handle)}
        for stamp, cwd, seconds, rid in cache[key]["prompts"]:
            root = roots.get(rid)
            if root is None or not _inside(cwd, root):
                continue
            when = datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone(tz)
            month = when.strftime("%Y-%m")
            totals[(rid, month)] = totals.get((rid, month), 0.0) + seconds / 3600
    return totals


def transcripts(since: float) -> list[Path]:
    """Main-session transcripts touched since `since` (subagent runs never carry owner prompts)."""
    if not TRANSCRIPTS.is_dir():
        return []
    return [
        p
        for p in TRANSCRIPTS.glob("**/*.jsonl")
        if "subagents" not in p.parts
        and not p.name.startswith("agent-")
        and p.stat().st_mtime >= since
    ]


def _month_start(now: datetime, back: int) -> datetime:
    first = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    for _ in range(back):
        first = (first - timedelta(days=1)).replace(day=1)
    return first


def sync(
    rt_call: Callable[[str, dict], object],
    state_file: Path,
    log: Callable[..., None],
    repo_for: Callable[[Optional[dict]], Optional[Path]],
    machine: str,
    force: bool = False,
) -> int:
    """Logs the unlogged measured labor of accepted requests; at most hourly unless forced. Returns entries logged."""
    state = json.loads(state_file.read_text()) if state_file.is_file() else {}
    if not force and time.time() - state.get("_checked", 0) < EVERY_SECONDS:
        return 0
    state["_checked"] = time.time()
    tz = datetime.now().astimezone().tzinfo
    now = datetime.now(tz)
    months = {now.strftime("%Y-%m"), _month_start(now, 1).strftime("%Y-%m")}
    open_months = set()
    # Case-insensitive: the machine name's spelling has varied ("iMac", "imac"), and a miss here does not skip one
    # entry, it makes the request look unlogged and the measured hours are logged again every hour.
    own = f"{MARK} {machine})".lower()
    for month in months:
        costs = rt_call("get_costs", {"month": month}) or {}
        if not costs.get("closed"):
            open_months.add(month)

    def logged_hours(rid: int, month: str) -> float:
        """Labor this machine already logged on one request, read from the request itself.

        Not from get_costs: that lists only the billed organisation's work logs, so for every other project it
        comes back empty and the same measured hours are logged again on every run (RT-0377).
        """
        request = rt_call("get_request", {"id": rid}) or {}
        total = 0.0
        for entry in request.get("work_logs") or []:  # type: ignore[union-attr]
            if entry.get("kind") != "labor" or entry.get("month") != month:
                continue
            text = (entry.get("description") or "").lower()
            if MARK in text and own not in text:
                continue  # another machine's measurement covers that machine's transcripts only
            total += float(entry.get("hours") or 0.0)
        return total

    projects = {p["id"]: p for p in rt_call("list_projects", {}) or []}
    roots = {}
    for request in rt_call("list_requests", {"status": ["accepted"]}) or []:
        root = repo_for(projects.get(request["project_id"]))
        if root is not None and root.is_dir():
            roots[int(request["id"])] = root
    cache = state.setdefault("files", {})
    files = transcripts(_month_start(now, 1).timestamp())
    keep = {str(p) for p in files}
    for stale in [k for k in cache if k not in keep]:
        del cache[stale]
    added = 0
    for (rid, month), hours in sorted(measured(files, cache, roots, tz).items()):
        if month not in open_months:
            continue
        missing = round(hours - logged_hours(rid, month), 2)
        if missing < MIN_HOURS:
            continue
        label = f"{month[5:]}/{month[:4]}"
        rt_call(
            "log_work",
            {
                "id": rid,
                "kind": "labor",
                "hours": missing,
                "month": month,
                "description": f"Thời gian chủ dự án làm việc trên yêu cầu tháng {label} ({MARK} {machine})",
            },
        )
        log("labor_logged", request=f"RT-{rid:04d}", month=month, hours=missing)
        added += 1
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state))
    return added
