#!/bin/zsh
# Makes a one-time "remember this device" link for the owner (ADR 0003) and prints it.
# Usage: scripts/device-link.sh "MacBook"   — the link works once, within 24 hours, for a one-year session.
# Normally the owner makes these on the admin page; this script is for the first device and for recovery.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/mise/shims:/usr/bin:/bin:/usr/sbin:/sbin"
[[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || source "$HOME/.zshenv"
LABEL=${1:?device name required}
# The hub origin: env RT_URL, else PUBLIC_URL of the rendered wrangler.jsonc (RT-1541); checked before any row is written.
HUB=$(node scripts/hub-url.mjs RT_URL)
[[ "$LABEL" =~ '^[A-Za-z0-9 ._-]{2,40}$' ]] || { echo "Device name: 2-40 letters, digits, space, . _ -"; exit 2; }
CODE=$(openssl rand -hex 32)
HASH=$(printf '%s' "$CODE" | shasum -a 256 | cut -d' ' -f1)
# LABEL is restricted to a safe alphabet above and HASH is hex, so the statement carries no free text.
pnpm exec wrangler d1 execute rt-db --remote --json --command "INSERT INTO device_links (code_hash, email, label, created_at, expires_at)
  SELECT '$HASH', email, '$LABEL', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day')
  FROM users WHERE role = 'owner' AND active = 1 ORDER BY created_at LIMIT 1" > /dev/null
echo "$HUB/device/$CODE"
