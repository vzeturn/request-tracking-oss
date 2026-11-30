"""Pushes this machine's Claude account limits to the hub for the owner's account bar (RT-0551, ADR 0090).

Claude Code's status line saves the account's 5-hour and 7-day usage to ~/.claude/rate-limits.json; capacity.read_limits
parses it. This sends the reading to POST /api/ingest/claude-limits with the ingest bearer (the same one as
ai_usage_push.py), tagged with the account this machine signs in with: RT_CLAUDE_ACCOUNT ("1" or "2"), or the file
~/.config/rt-watcher/claude-account. The hub keeps only a reading newer than the one it has, so a re-push is harmless;
an unchanged reading is not sent again. Runs from the watcher at most every 5 minutes, or once by hand:
    RT_URL=https://rt.example.com RT_INGEST_TOKEN=... RT_CLAUDE_ACCOUNT=2 python3 agent/claude_limits_push.py
"""

from __future__ import annotations

import json
import os
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

import capacity
import claude_usage_probe
from ai_usage_push import HubUnknown, hub_url, ingest_token

EVERY_SECONDS = 300
STALE_SECONDS = 900  # a status-line reading older than this is replaced by a `/usage` probe
PROBE_EVERY_SECONDS = 1800
ACCOUNTS = ("1", "2", "3", "4")  # the hub's ACCOUNT_IDS (src/services/accountLanes.ts, RT-0659)
ACCOUNT_FILE = Path.home() / ".config" / "rt-watcher" / "claude-account"
LIMITS_FILE = Path(os.environ.get("RT_WATCH_LIMITS_FILE", str(Path.home() / ".claude" / "rate-limits.json")))

Opener = Callable[..., object]


def account_id() -> Optional[str]:
    """The Claude account this machine runs on, or None when it is not set (or not one the hub knows)."""
    value = os.environ.get("RT_CLAUDE_ACCOUNT", "").strip()
    if not value and ACCOUNT_FILE.is_file():
        value = ACCOUNT_FILE.read_text().strip()
    return value if value in ACCOUNTS else None


def _iso(epoch: Optional[float]) -> Optional[str]:
    return None if epoch is None else datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def payload(limits: capacity.Limits, account: str, machine: str) -> dict:
    """The hub's ingest body for one reading; a missing 5-hour window is sent as null."""
    return {
        "account": account,
        "machine": machine[:80],
        "reading_at": _iso(limits.at),
        "five_hour": None
        if limits.five_hour is None
        else {"used_percentage": limits.five_hour, "resets_at": _iso(limits.five_reset)},
        "seven_day": {"used_percentage": limits.weekly, "resets_at": _iso(limits.weekly_reset)},
    }


def post(url: str, token: str, body: dict, opener: Opener = urllib.request.urlopen) -> bool:
    """Sends one reading; True when the hub kept it (False: it already had a newer one)."""
    request = urllib.request.Request(
        f"{url.rstrip('/')}/api/ingest/claude-limits",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "rt-claude-limits/1"},
        method="POST",
    )
    with opener(request, timeout=30) as response:  # type: ignore[attr-defined]
        return bool(json.load(response).get("stored"))


def sync(
    state_file: Path,
    log: Callable[..., None],
    machine: str,
    hub_url: str,
    limits_file: Path = LIMITS_FILE,
    force: bool = False,
    opener: Opener = urllib.request.urlopen,
) -> Optional[bool]:
    """At most every 5 minutes: pushes a new reading. Returns whether the hub kept it, or None when nothing was sent."""
    state = json.loads(state_file.read_text()) if state_file.is_file() else {}
    if not force and time.time() - state.get("_checked", 0) < EVERY_SECONDS:
        return None
    state["_checked"] = time.time()

    def save() -> None:
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps(state))

    account, token = account_id(), ingest_token()
    off = "" if account and token else ("no RT_CLAUDE_ACCOUNT" if not account else "no RT_INGEST_TOKEN")
    if off:
        if state.get("_off") != off:  # said once, not every 5 minutes
            log("claude_limits_push_off", reason=off)
        state["_off"] = off
        save()
        return None
    state.pop("_off", None)
    limits = capacity.read_limits(limits_file)
    if (limits is None or time.time() - limits.at > STALE_SECONDS) and time.time() - state.get("_probed", 0) >= PROBE_EVERY_SECONDS:
        state["_probed"] = time.time()
        limits = claude_usage_probe.probe(time.time()) or limits  # the status line is idle: ask `/usage` itself
    if limits is None or (state.get("_sent_at") == limits.at and state.get("_account") == account):
        save()
        return None  # no reading yet, or the same one already sent
    save()  # the check time is kept even when the post below fails, so a refusal is retried every 5 minutes only
    stored = post(hub_url, token, payload(limits, account, machine), opener)
    state.update(_sent_at=limits.at, _account=account)
    save()
    log("claude_limits_pushed", account=account, stored=stored)
    return stored


def main() -> None:
    account, token = account_id(), ingest_token()
    if not account:
        raise SystemExit('RT_CLAUDE_ACCOUNT must be "1" to "4"')
    if not token:
        raise SystemExit("RT_INGEST_TOKEN is not set")
    limits = capacity.read_limits(LIMITS_FILE)
    if limits is None or time.time() - limits.at > STALE_SECONDS:
        limits = claude_usage_probe.probe(time.time()) or limits
    if limits is None:
        raise SystemExit(f"no reading in {LIMITS_FILE}")
    machine = os.environ.get("RT_MACHINE_NAME") or os.uname().nodename
    try:
        url = hub_url()
    except HubUnknown as error:
        raise SystemExit(str(error)) from None
    print(json.dumps({"stored": post(url, token, payload(limits, account, machine))}))


if __name__ == "__main__":
    main()
