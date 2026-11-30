#!/usr/bin/env bash
# Kit loader for shared cloud environments (RT-0479). Served at __RT_PUBLIC_URL__/cloud/kit.sh.
#
# The environment holds one secret, RT_KIT_KEY (a kit key issued on the hub for one project). This script trades it for
# that project's keys, writes them to ~/.config/rt-kit/kit.env (0600) and makes every new shell load them. It prints
# key names only, never values. Run it at session start (a SessionStart hook) so a rotated key is picked up next session.
#
#   curl -fsSL __RT_PUBLIC_URL__/cloud/kit.sh | bash
set -u

HUB=${RT_HUB:-__RT_PUBLIC_URL__}
DIR="$HOME/.config/rt-kit"
FILE="$DIR/kit.env"

if [ -z "${RT_KIT_KEY:-}" ]; then
  echo "rt-kit: RT_KIT_KEY is not set in this environment; no keys loaded." >&2
  exit 0
fi
mkdir -p "$DIR" && chmod 700 "$DIR"
TMP=$(mktemp "$DIR/.kit.XXXXXX")
code=$(curl -sS --max-time 30 -o "$TMP" -w '%{http_code}' -H "Authorization: Bearer $RT_KIT_KEY" "$HUB/cloud/kit" 2>/dev/null || echo 000)
if [ "$code" != 200 ]; then
  rm -f "$TMP"
  echo "rt-kit: hub answered $code; keys not refreshed (an older copy, if any, stays in $FILE)." >&2
  exit 0
fi
chmod 600 "$TMP" && mv "$TMP" "$FILE"
for rc in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.zshrc"; do
  [ -f "$rc" ] || [ "$rc" = "$HOME/.bashrc" ] || continue
  grep -qs 'rt-kit/kit.env' "$rc" || printf '\n[ -f "%s" ] && . "%s"\n' "$FILE" "$FILE" >>"$rc"
done
# Claude Code: CLAUDE_ENV_FILE (SessionStart hooks) makes the keys visible to every later Bash call of this session.
if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  grep -v '^#' "$FILE" >>"$CLAUDE_ENV_FILE"
fi
NAMES=$(sed -n 's/^export \([A-Z0-9_]*\)=.*/\1/p' "$FILE" | grep -vx RT_KIT_PROJECT)
echo "rt-kit: loaded $(printf '%s\n' "$NAMES" | grep -c .) keys for $(sed -n "s/^export RT_KIT_PROJECT='\(.*\)'/\1/p" "$FILE"): $(printf '%s' "$NAMES" | tr '\n' ' ')"
