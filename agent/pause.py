"""Owner's pause of this machine's watcher: while it holds, the watcher hands out no work here and reports no free
capacity; sessions already running go on. The state file `pause_until` holds one ISO time with an offset
(e.g. 2026-11-30T13:00:00+07:00); the pause ends by itself at that time and the file is removed."""

from datetime import datetime
from pathlib import Path
from typing import Callable

FILE = "pause_until"


def until(state_dir: Path, now: float, log: Callable[..., None]) -> float:
    """Epoch seconds the pause lasts to, or 0.0 when the machine is not paused."""
    path = state_dir / FILE
    try:
        text = path.read_text().strip()
    except FileNotFoundError:
        return 0.0
    try:
        moment = datetime.fromisoformat(text)
        if moment.tzinfo is None:
            raise ValueError("no UTC offset")
        end = moment.timestamp()
    except ValueError as error:
        # An unreadable pause must not silently stop the machine for good: say so and carry on working.
        log("pause_unreadable", value=text[:40], error=str(error))
        return 0.0
    if end <= now:
        path.unlink(missing_ok=True)
        log("pause_ended")
        return 0.0
    return end
