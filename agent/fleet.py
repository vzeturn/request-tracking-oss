"""Several machines, one queue: what the watcher on this machine needs to share the work with the others.

Each machine runs its own watcher and its own Claude plan. It checks in with what it can still take on and which
projects it has checked out, claims a request before handing it to a session (so two machines never work the same
one), renews what it holds, and leaves a request alone that another machine holds or has more room for. See
docs/adr/0022 and docs/MULTI_MACHINE.md.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable


def _hostname() -> str:
    """This machine's short name.

    A Mac with no DNS name reports its IP address as the hostname, and the first dot-separated part of that is a
    number ("192"), not a name. A number identifies nothing and, worse, it stops matching entries this machine
    wrote earlier under its real name, so the watcher stops recognising its own work. Fall back to the computer
    name macOS shows in System Settings.
    """
    host = socket.gethostname().split(".")[0].strip()
    if host and not host.isdigit():
        return host
    try:
        name = subprocess.run(
            ["scutil", "--get", "ComputerName"],
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        name = ""
    # "iMac của IMAC" -> "imac": the first word is the model, the rest is the owner's name.
    first = name.split()[0] if name else ""
    return first or "unknown"


MACHINE = (
    (os.environ.get("RT_MACHINE") or _hostname()).strip().lower().replace("_", "-")
)
NAME = os.environ.get("RT_MACHINE_NAME") or MACHINE
# Per-machine checkout locations: {"project-id": "~/Code/project"}; a project not listed uses its repo_path.
REPOS_FILE = Path(
    os.environ.get(
        "RT_WATCH_REPOS_FILE",
        str(Path.home() / ".config" / "rt-watcher" / "repos.json"),
    )
)
LEASE_MINUTES = int(os.environ.get("RT_WATCH_LEASE_MINUTES", "120"))
# A held request is renewed once less than this is left of its lease.
RENEW_BEFORE = 60 * 60

RtCall = Callable[[str, dict], object]
peers: list[dict] = []  # the other live machines, from the last check-in
# RT-1312: the hub's cloud dispatch switch, from the last check-in. True: the cloud takes no RT work, so this machine
# takes what it would otherwise leave to the cloud. False (and any reply without it) is the cloud-first default.
cloud_off = False


def _overrides() -> dict:
    try:
        data = json.loads(REPOS_FILE.read_text())
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError(f"{REPOS_FILE} must be a JSON object of project id -> path")
    return data


def repo_for(project: dict | None) -> Path | None:
    """Where this machine has the project checked out, or None."""
    if not project:
        return None
    path = _overrides().get(project["id"]) or project.get("repo_path")
    return Path(os.path.expanduser(path)) if path else None


def local_projects(projects: list[dict]) -> list[str]:
    """Ids of the projects this machine can work on."""
    return [
        p["id"] for p in projects if (repo := repo_for(p)) is not None and repo.is_dir()
    ]


def _epoch(iso: str) -> float:
    return (
        datetime.fromisoformat(iso.replace("Z", "+00:00"))
        .astimezone(timezone.utc)
        .timestamp()
        if iso
        else 0.0
    )


def held_elsewhere(request: dict, now: float) -> bool:
    """Another machine holds the request and its lease still runs."""
    holder = request.get("claimed_by") or ""
    return (
        holder not in ("", MACHINE) and _epoch(request.get("claim_until") or "") > now
    )


def cloud_takes(
    request: dict, project: dict | None, imac_only: bool, hard: bool
) -> bool:
    """IMAC_ONLY mode leaves work the cloud can do to the cloud; never while the hub has cloud dispatch off (RT-1312).

    hard: this machine takes the request anyway because it is hard (RT_WATCH_IMAC_TAKES_HARD)."""
    if not imac_only or cloud_off:
        return False
    needs_imac = request.get("requires_imac") or (
        request.get("waiting_note") or ""
    ).startswith("[cần iMac]")
    return bool(not needs_imac and (project or {}).get("github") and not hard)


def peer_has(project_id: str) -> bool:
    """A live machine other than this one has the project checked out."""
    return any(project_id in (p.get("projects") or []) for p in peers)


def checkin(
    rt_call: RtCall,
    note: str,
    free_units: float,
    weekly_pct: float | None,
    projects: list[str],
) -> None:
    global cloud_off
    reply = rt_call(
        "watcher_checkin",
        {
            "machine": MACHINE,
            "name": NAME,
            "note": note,
            "free_units": round(free_units, 1),
            "weekly_pct": weekly_pct,
            "projects": projects,
        },
    )
    machines = reply.get("machines") if isinstance(reply, dict) else None
    peers[:] = [m for m in machines or [] if m.get("id") != MACHINE]
    cloud_off = isinstance(reply, dict) and reply.get("cloud_off") is True


def sign_off(rt_call: RtCall) -> None:
    """The machine shuts down on purpose (RT-0482): the hub stops counting on it, frees its leases and does not alert."""
    rt_call("watcher_checkin", {"machine": MACHINE, "offline": True})


def claim(rt_call: RtCall, request_id: int) -> tuple[bool, str]:
    """Takes the request for this machine; (False, why) when it is another machine's to do."""
    reply = rt_call(
        "claim_work",
        {"machine": MACHINE, "id": request_id, "lease_minutes": LEASE_MINUTES},
    )
    if not isinstance(reply, dict):
        raise RuntimeError(f"claim_work answered {reply!r}")
    return bool(reply.get("claimed")), str(reply.get("reason") or "")


def release(rt_call: RtCall, request_id: int) -> None:
    """Gives back a lease this machine took but cannot work now, so the cloud takes the request at once."""
    rt_call("claim_work", {"machine": MACHINE, "id": request_id, "release": True})


def renew(rt_call: RtCall, watched: list[dict], now: float) -> int:
    """Keeps this machine's leases alive while its requests are still being worked; returns how many were renewed."""
    renewed = 0
    for request in watched:
        if (
            request.get("claimed_by") == MACHINE
            and _epoch(request.get("claim_until") or "") - now < RENEW_BEFORE
        ):
            claim(rt_call, request["id"])
            renewed += 1
    return renewed
