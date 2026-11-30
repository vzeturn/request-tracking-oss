#!/usr/bin/env bash
# Installs the hub's second Anthropic API key as Worker secret ANTHROPIC_API_KEY_2 (RT-0575, ADR 0035 update).
# The background AI lane starts on it and either key takes over when the other is refused (src/ai/client.ts).
# Usage: scripts/set-second-api-key.sh   (key input hidden; never pass the key as an argument)
set -euo pipefail
cd "$(dirname "$0")/.."
read -r -s -p "Second Anthropic API key (hidden): " KEY; echo
[[ "$KEY" == sk-ant-* ]] || { echo "This does not look like an Anthropic API key (sk-ant-...)." >&2; exit 1; }
printf '%s' "$KEY" | npx wrangler secret put ANTHROPIC_API_KEY_2 >/dev/null
unset KEY
echo "Installed. Background AI jobs now start on key 2; a refused key shows as ai_key_failover in the Worker log."
