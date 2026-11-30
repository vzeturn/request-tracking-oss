#!/bin/zsh
# Pause or resume this machine's RT watcher (agent/pause.py): while paused it starts no work here and reports no free
# capacity; sessions already running go on. The pause ends by itself.
#   scripts/watcher-pause.sh 13:00                       until 13:00 today, local time (tomorrow when already past)
#   scripts/watcher-pause.sh 2026-12-01T08:00:00+07:00   until an exact time (offset required)
#   scripts/watcher-pause.sh off                         resume now
#   scripts/watcher-pause.sh status                      show the pause and the watcher's last pause lines
# RT_WATCHER_STATE_DIR overrides the state directory (default: the watcher's own).
set -euo pipefail
state="${RT_WATCHER_STATE_DIR:-$HOME/Library/Application Support/rt-watcher}"
file="$state/pause_until"
log="$HOME/Library/Logs/rt-watcher.log"
arg="${1:-status}"

case "$arg" in
  status)
    if [[ -f "$file" ]]; then echo "paused until $(cat "$file")"; else echo "not paused"; fi
    [[ -f "$log" ]] && tail -n 300 "$log" | grep -E '"event": "(paused|pause_ended|pause_unreadable)"' | tail -n 3 || true
    ;;
  off)
    rm -f "$file"; echo "resumed" ;;
  *)
    until="$(python3 - "$arg" <<'PY'
import sys
from datetime import datetime, timedelta
text = sys.argv[1]
now = datetime.now().astimezone()
try:
    if len(text) <= 5:
        hour, minute = (int(part) for part in text.split(":"))
        moment = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if moment <= now:
            moment += timedelta(days=1)
    else:
        moment = datetime.fromisoformat(text)
        if moment.tzinfo is None:
            raise ValueError("an exact time needs a UTC offset, e.g. +07:00")
        if moment <= now:
            raise ValueError("that time has passed")
except ValueError as error:
    sys.exit(f"watcher-pause: {error}")
print(moment.isoformat(timespec="seconds"))
PY
)"
    mkdir -p "$state"
    print -r -- "$until" > "$file"
    echo "paused until $until (the watcher picks it up at its next tick)"
    ;;
esac
