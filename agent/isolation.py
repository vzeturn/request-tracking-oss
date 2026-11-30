"""Per-request port block and scratch database name, so parallel workers never collide (RT-1540, Orca F6).

Off by default: worker_launch only exports the values when RT_WATCH_ORCA_F6=1 (mirrors the hub setting
orca_f6_enabled, default off; the hub setting carries the expiry). A JSON state file guarded by flock holds the
allocations; each records the pid that took it, so a crashed owner's block is reclaimed by the next allocate().
"""

from __future__ import annotations

import fcntl
import json
import os
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

BLOCK = 10


def state_dir() -> Path:
    return Path(
        os.environ.get(
            "RT_WATCH_ISOLATION_DIR", str(Path.home() / ".rt-watcher" / "isolation")
        )
    )


def port_base_start() -> int:
    return int(os.environ.get("RT_WATCH_PORT_BASE", "41000"))


def max_blocks() -> int:
    return int(os.environ.get("RT_WATCH_PORT_BLOCKS", "200"))


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


@contextmanager
def locked() -> Iterator[dict]:
    root = state_dir()
    root.mkdir(parents=True, exist_ok=True)
    with open(root / "lock", "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = root / "allocations.json"
        state = json.loads(path.read_text()) if path.exists() else {}
        yield state
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, sort_keys=True))
        os.replace(tmp, path)


def allocate(request_id: int) -> dict:
    """The request's port block and scratch DB name; the same request gets the same block back."""
    with locked() as state:
        key = str(request_id)
        for k in [k for k, v in state.items() if k != key and not alive(int(v["pid"]))]:
            del state[k]  # owner crashed without release
        if key in state:
            state[key]["pid"] = os.getpid()
        else:
            used = {v["port_base"] for v in state.values()}
            base = next(
                (
                    b
                    for b in (
                        port_base_start() + i * BLOCK for i in range(max_blocks())
                    )
                    if b not in used
                ),
                None,
            )
            if base is None:
                raise RuntimeError("no free port block left for isolation")
            state[key] = {
                "port_base": base,
                "db_name": f"rt_scratch_{int(request_id)}",
                "pid": os.getpid(),
            }
        v = state[key]
        return {"port_base": v["port_base"], "db_name": v["db_name"]}


def release(request_id: int) -> None:
    with locked() as state:
        state.pop(str(request_id), None)
