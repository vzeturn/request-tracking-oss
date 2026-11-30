#!/bin/zsh
# One-shot Discord wiring for decision cards (ADR 0116). Fill deploy/secrets/discord.env (gitignored) first;
# see docs/DISCORD_SETUP.md. Sets the Worker secrets, points Discord at the interactions endpoint and posts a
# hello message. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/mise/shims:/usr/bin:/bin:/usr/sbin:/sbin"
[[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || source "$HOME/.zshenv"

ENV_FILE=deploy/secrets/discord.env
[[ -f $ENV_FILE ]] || { echo "Missing $ENV_FILE"; exit 2; }
set -a; source $ENV_FILE; set +a
for name in DISCORD_APP_ID DISCORD_PUBLIC_KEY DISCORD_BOT_TOKEN DISCORD_CHANNEL_ID DISCORD_OWNER_IDS; do
  [[ -n "${(P)name:-}" ]] || { echo "$name is empty in $ENV_FILE"; exit 2; }
done

# The hub origin: env RT_URL, else PUBLIC_URL of the rendered wrangler.jsonc (RT-1541).
HUB=$(node scripts/hub-url.mjs RT_URL)
API=https://discord.com/api/v10
call() { curl -sS --fail-with-body -m 20 -H "Authorization: Bot $DISCORD_BOT_TOKEN" -H 'content-type: application/json' "$@"; }

echo "== bot identity"
call "$API/users/@me" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["username"], d["id"])'

echo "== worker secrets"
for name in DISCORD_PUBLIC_KEY DISCORD_BOT_TOKEN DISCORD_CHANNEL_ID DISCORD_OWNER_IDS; do
  printf '%s' "${(P)name}" | pnpm exec wrangler secret put $name 2>&1 | grep -iE 'success|error'
done

echo "== interactions endpoint (Discord verifies it with a signed ping)"
call -X PATCH "$API/applications/@me" -d "{\"interactions_endpoint_url\":\"$HUB/discord/interactions\"}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin).get("interactions_endpoint_url"))'

echo "== hello message"
call -X POST "$API/channels/$DISCORD_CHANNEL_ID/messages" \
  -d '{"content":"Request Tracking đã kết nối. Câu hỏi quyết định cho chủ dự án sẽ hiện ở kênh này dưới dạng thẻ có nút chọn."}' \
  | python3 -c 'import json,sys; print("message", json.load(sys.stdin)["id"])'
echo "== done"
