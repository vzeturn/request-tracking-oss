#!/bin/bash
# Installs (or refreshes) the LaunchAgent that runs the weekly demo crawl on this Mac (RT-1407, ADR 0152):
# vn.example.rt-demo-crawl, Monday 09:30 local time (the iMac runs GMT+7), log ~/Library/Logs/rt-demo-crawl.log.
# A Monday the Mac slept through runs at wake (launchd catches up a missed calendar slot once).
# Remove: launchctl bootout gui/$(id -u)/vn.example.rt-demo-crawl && rm ~/Library/LaunchAgents/vn.example.rt-demo-crawl.plist
set -euo pipefail

LABEL="vn.example.rt-demo-crawl"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir | sed 's#/.git$##')"
INSTALL_DIR="$HOME/Library/Application Support/rt-demo-crawl"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

# The LaunchAgent runs a copy of weekly.sh outside any worktree, so removing a worktree never breaks the schedule.
mkdir -p "$INSTALL_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
install -m 0755 "$HERE/weekly.sh" "$INSTALL_DIR/weekly.sh"

cat > "$PLIST" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>$INSTALL_DIR/weekly.sh</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key><string>$HOME</string>
		<key>PATH</key><string>$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>RT_DEMO_CRAWL_REPO</key><string>$REPO</string>
	</dict>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Weekday</key><integer>1</integer>
		<key>Hour</key><integer>9</integer>
		<key>Minute</key><integer>30</integer>
	</dict>
	<key>WorkingDirectory</key><string>$HOME</string>
	<key>StandardOutPath</key><string>$HOME/Library/Logs/rt-demo-crawl.log</string>
	<key>StandardErrorPath</key><string>$HOME/Library/Logs/rt-demo-crawl.log</string>
	<key>LowPriorityIO</key><true/>
	<key>Nice</key><integer>5</integer>
</dict>
</plist>
PLIST_END

plutil -lint "$PLIST" >/dev/null
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "installed $LABEL (Monday 09:30), runs $INSTALL_DIR/weekly.sh from $REPO"
