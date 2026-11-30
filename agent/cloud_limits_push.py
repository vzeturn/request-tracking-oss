"""A cloud session measures its own Claude account's limits and pushes them to the hub (RT-0699).

Nested `claude -p` prints a `rate_limit_event` carrying the account's real 5-hour and 7-day windows
(`unifiedWindows.<name>.utilization` 0..1, `resetsAt` epoch seconds). The epochs become ISO times here, in code,
never by hand. The session's dispatch token is the bearer; the hub names the account and machine from it.
Run: python3 cloud_limits_push.py   (env RT_URL, RT_LEAD_DIR; token in <RT_LEAD_DIR>/token)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

PROBE_CMD = ["claude", "-p", "Reply with just OK", "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5"]
THROTTLE_SECONDS = 600


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _find(node: Any, key: str) -> Optional[dict]:
    if isinstance(node, dict):
        if isinstance(node.get(key), dict):
            return node[key]
        for value in node.values():
            found = _find(value, key)
            if found:
                return found
    return None


def _window(raw: Any) -> Optional[dict]:
    if not isinstance(raw, dict) or not isinstance(raw.get("utilization"), (int, float)):
        return None
    resets = raw.get("resetsAt")
    return {
        "used_percentage": round(float(raw["utilization"]) * 100, 1),
        "resets_at": _iso(float(resets)) if isinstance(resets, (int, float)) else None,
    }


def parse(stream: str, now: float) -> Optional[dict]:
    """The reading body from stream-json output, or None when no event carried the weekly window."""
    for line in reversed(stream.splitlines()):
        try:
            event = json.loads(line)
        except ValueError:
            continue
        windows = _find(event, "unifiedWindows") if isinstance(event, dict) else None
        if not windows:
            continue
        seven = _window(windows.get("seven_day"))
        if seven:
            return {"reading_at": _iso(now), "five_hour": _window(windows.get("five_hour")), "seven_day": seven}
    return None


LAST_ERROR = ""


def probe(now: float, run: Callable[..., Any] = subprocess.run) -> Optional[dict]:
    """The reading, or None; why it failed is kept in LAST_ERROR so the hub can show it (the session never sees this)."""
    global LAST_ERROR
    try:
        done = run(PROBE_CMD, capture_output=True, text=True, timeout=90, cwd="/tmp")
    except (OSError, subprocess.SubprocessError) as error:
        LAST_ERROR = f"{type(error).__name__}: {error}"[:300]
        return None
    body = parse(done.stdout or "", now)
    if body is None:
        LAST_ERROR = f"exit {done.returncode}; stderr: {(done.stderr or '').strip()[-150:]}; stdout: {(done.stdout or '').strip()[-100:]}"[:300]
    return body


def push(url: str, token: str, body: dict, opener: Callable[..., Any] = urllib.request.urlopen) -> dict:
    request = urllib.request.Request(
        f"{url.rstrip('/')}/api/ingest/claude-limits", data=json.dumps(body).encode(), method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                 "User-Agent": "rt-limits-push/1"},
    )
    with opener(request, timeout=30) as answer:
        return json.loads(answer.read().decode() or "{}")


def main(now: Callable[[], float] = time.time) -> int:
    folder = Path(os.environ.get("RT_LEAD_DIR", str(Path.home() / ".config" / "rt-cloud")))
    stamp = folder / "limits_pushed_at"
    try:
        if now() - float(stamp.read_text()) < THROTTLE_SECONDS and "--force" not in sys.argv:
            print("limits: pushed recently")
            return 0
    except (OSError, ValueError):
        pass
    token = (folder / "token").read_text().strip() if (folder / "token").exists() else ""
    if not token:
        print("limits: no dispatch token")
        return 0
    # RT-1541: no default hub; lead.sh passes RT_URL="$HUB".
    hub = os.environ.get("RT_URL", "").rstrip("/")
    if not hub:
        print("limits: RT_URL is not set (the hub origin)")
        return 1
    body = probe(now())
    if not body:
        print("limits: no rate_limit_event in the probe output")
        try:  # tell the hub why, so the owner sees it instead of a silent account
            push(hub, token, {"probe_error": LAST_ERROR or "no output"})
        except (OSError, ValueError):
            pass
        return 1
    answer = push(hub, token, body)
    stamp.write_text(str(now()))
    print(f"limits pushed: week {body['seven_day']['used_percentage']}% resets {body['seven_day']['resets_at']} stored={answer.get('stored')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
