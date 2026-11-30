#!/usr/bin/env bash
# Installs the hub's third Anthropic API key (RT-0575, the "Kiro" credit) as Worker secret ANTHROPIC_API_KEY_3 and,
# when the key belongs to an Anthropic-compatible gateway, its base URL as ANTHROPIC_BASE_URL_3.
# The key is checked with one free GET /v1/models before it is installed; nothing is printed or written to disk.
# Key 2 is not touched (it stays off until its credit arrives). The background AI lane starts on key 3.
# Usage: scripts/set-third-api-key.sh   (key input hidden; never pass the key as an argument)
set -euo pipefail
cd "$(dirname "$0")/.."
read -r -s -p "Third API key (hidden): " KEY; echo
[[ -n "$KEY" ]] || { echo "No key given." >&2; exit 1; }
read -r -p "Base URL (Enter = api.anthropic.com; a gateway without the trailing /v1): " BASE
BASE="${BASE%/}"; BASE="${BASE%/v1}"
CHECK="${BASE:-https://api.anthropic.com}/v1/models?limit=1"
AUTH=(-H "x-api-key: $KEY")
[[ -n "$BASE" ]] && AUTH+=(-H "authorization: Bearer $KEY")   # gateways may want either header (src/ai/client.ts)
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$CHECK" "${AUTH[@]}" -H 'anthropic-version: 2023-06-01' || true)
if [[ "$CODE" != 200 ]]; then
  echo "The key was not accepted at ${BASE:-https://api.anthropic.com} (HTTP $CODE). Nothing installed." >&2
  unset KEY AUTH; exit 1
fi
printf '%s' "$KEY" | npx wrangler secret put ANTHROPIC_API_KEY_3 >/dev/null
unset KEY AUTH
if [[ -n "$BASE" ]]; then
  printf '%s' "$BASE" | npx wrangler secret put ANTHROPIC_BASE_URL_3 >/dev/null
else
  npx wrangler secret delete ANTHROPIC_BASE_URL_3 --force >/dev/null 2>&1 || true
fi
echo "Installed. Background AI jobs now start on key 3; a refused key shows as ai_key_failover in the Worker log."
