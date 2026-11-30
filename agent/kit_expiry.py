"""The iMac renews the Fly keys only it can mint (RT-1083, ADR 0134).

The hub's daily kit-expiry sweep records every key in `kit_key_meta`; keys whose renew_strategy is `imac_fly`
(a deploy token of an app in the owner's personal Fly organization,) are left to this module, because the
hub's org tokens cannot mint for them. Once a day the watcher asks the hub for the table (`kit_expiry_status`), and for each
imac_fly key that is expiring or revoked cuts a replacement valid at least MIN_VALID_DAYS with flyctl, proves it with
`fly status`, stores it with set_cloud_kit merge, and only then reports it renewed. A failure is logged, never a value.
Run: called by rt_watcher each round (throttled to once a day); python3 kit_expiry.py --force for a manual pass.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Callable, Optional

EVERY_SECONDS = 20 * 3600
MIN_VALID_DAYS = 90
Rt = Callable[[str, dict], object]
Run = Callable[..., subprocess.CompletedProcess]


def _json(reply: object) -> dict:
    return json.loads(reply) if isinstance(reply, str) else reply  # type: ignore[return-value]


def app_of(name: str) -> Optional[str]:
    """FLY_API_TOKEN_SEA_HL_HUB -> sea-hl-hub; None for any other name."""
    prefix = "FLY_API_TOKEN_"
    return name[len(prefix):].lower().replace("_", "-") if name.startswith(prefix) and len(name) > len(prefix) else None


def due(rows: list[dict]) -> list[dict]:
    """The imac_fly keys the sweep saw revoked or expiring."""
    return [r for r in rows if r.get("renew_strategy") == "imac_fly" and r.get("last_status") in ("expiring", "revoked")]


def mint(row: dict, run: Run) -> tuple[Optional[str], Optional[str]]:
    """(new token, app or None for an org token) from flyctl, valid MIN_VALID_DAYS+10 days; (None, ...) when flyctl refuses."""
    hours = f"{(MIN_VALID_DAYS + 10) * 24}h"
    app = app_of(row["name"]) if row.get("kind") == "fly_app" else None
    if row.get("kind") == "fly_app" and app:
        cmd = ["fly", "tokens", "create", "deploy", "-a", app, "-x", hours, "--json"]
    else:
        return None, None
    done = run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode != 0:
        return None, app
    try:
        token = json.loads(done.stdout).get("token")
    except (ValueError, AttributeError):
        token = None
    return (token if isinstance(token, str) and token else None), app


def proves(token: str, app: Optional[str], run: Run) -> bool:
    """The new token works: `fly status` for an app token, `fly orgs list` for an org token."""
    cmd = ["fly", "status", "-a", app] if app else ["fly", "orgs", "list"]
    done = run(cmd, capture_output=True, text=True, timeout=120, env={**os.environ, "FLY_API_TOKEN": token})
    return done.returncode == 0


def renew(rt: Rt, log: Callable[..., None], run: Run, rows: list[dict]) -> list[str]:
    renewed: list[str] = []
    for row in due(rows):
        key = f"{row['project_id']}/{row['name']}"
        token, app = mint(row, run)
        if not token:
            log("kit_expiry_mint_failed", key=key)
            continue
        if not proves(token, app, run):
            log("kit_expiry_proof_failed", key=key)
            continue
        rt("set_cloud_kit", {"project_id": row["project_id"], "secrets": {row["name"]: token}, "merge": True})
        renewed.append(key)
        log("kit_expiry_renewed", key=key)
    return renewed


def sync(rt: Rt, state_file: Path, log: Callable[..., None], force: bool = False, run: Run = subprocess.run, now: Callable[[], float] = time.time) -> list[str]:
    """At most once a day: renews what the hub left to this machine. Returns the renewed keys."""
    state = json.loads(state_file.read_text()) if state_file.is_file() else {}
    if not force and now() - state.get("_checked", 0) < EVERY_SECONDS:
        return []
    state["_checked"] = now()
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state))
    table = _json(rt("kit_expiry_status", {}))
    renewed = renew(rt, log, run, table.get("keys", []))
    if renewed:
        _json(rt("kit_expiry_status", {"run": True}))  # re-probe so the table shows the new keys now
    return renewed


if __name__ == "__main__":  # pragma: no cover - manual pass
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from rt_watcher import STATE_DIR, log as _log, rt_call  # noqa: E402

    print(json.dumps(sync(rt_call, STATE_DIR / "kit_expiry.json", _log, force="--force" in sys.argv)))
