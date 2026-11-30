#!/bin/zsh
# Installs (or reinstalls) the rt-watcher launchd agent: it starts at login and is restarted if it stops.
# Usage: agent/install.sh            install and start
#        RT_MACHINE=mac-mini RT_MACHINE_NAME="Mac mini" agent/install.sh   name this machine (ADR 0022)
#        agent/install.sh --remove   stop and remove
set -euo pipefail

LABEL="vn.example.rt-watcher"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SCRIPT="${0:A:h}/rt_watcher.py"
LOG="$HOME/Library/Logs/rt-watcher.log"
DOMAIN="gui/$(id -u)"
MACHINE="${RT_MACHINE:-$(hostname -s | tr '[:upper:]_' '[:lower:]-')}"
MACHINE_NAME="${RT_MACHINE_NAME:-$MACHINE}"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
if [[ "${1:-}" == "--remove" ]]; then
  rm -f "$PLIST"
  echo "removed $LABEL"
  exit 0
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array><string>/usr/bin/python3</string><string>$SCRIPT</string></array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key><string>$HOME</string>
		<key>PATH</key><string>$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>SHELL</key><string>/bin/zsh</string>
		<key>TERM</key><string>xterm-256color</string>
		<key>RT_MACHINE</key><string>$MACHINE</string>
		<key>RT_MACHINE_NAME</key><string>$MACHINE_NAME</string>
	</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>30</integer>
	<key>WorkingDirectory</key><string>$HOME</string>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootstrap "$DOMAIN" "$PLIST"
echo "installed $LABEL on machine $MACHINE ($MACHINE_NAME) -> $SCRIPT (log: $LOG)"
