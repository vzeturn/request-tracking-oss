#!/usr/bin/env bash
# Installs the API-trigger URL and token of the RT dispatch routine on the owner's Claude account <n> as Worker secrets
# ROUTINE_FIRE_URL_<n> / ROUTINE_FIRE_TOKEN_<n>, plus its plan ROUTINE_PLAN_<n> (pro|max|ultra), which sets its share of
# cloud work (docs/SECOND_CLAUDE_ACCOUNT.md). Account 1 uses the names without a suffix (ROUTINE_FIRE_URL, ...).
# Default plan: max for accounts 1 and 2, pro for account 3 and later (RT-0659).
# Usage: scripts/set-account-fire.sh <n>             (prompts, token input hidden)
#        scripts/set-account-fire.sh <n> <env-file>  (file with ROUTINE_FIRE_URL_<n>=..., ROUTINE_FIRE_TOKEN_<n>=...,
#                                                     optional ROUTINE_PLAN_<n>=...; no suffix for n=1)
# Values are never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
n="${1:-}"
[[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "Usage: $0 <account number> [env-file]" >&2; exit 1; }
suffix=""
[[ "$n" == 1 ]] || suffix="_$n"
url_name="ROUTINE_FIRE_URL$suffix"
token_name="ROUTINE_FIRE_TOKEN$suffix"
plan_name="ROUTINE_PLAN$suffix"
default_plan=max
(( n >= 3 )) && default_plan=pro
if [[ $# -ge 2 ]]; then
  # shellcheck disable=SC1090
  source "$2"
  url="${!url_name:-}"
  token="${!token_name:-}"
  plan="${!plan_name:-}"
else
  read -r -p "Fire URL of account $n (https://api.anthropic.com/v1/claude_code/routines/.../fire): " url
  read -r -s -p "Fire token (hidden): " token; echo
  read -r -p "Claude plan of account $n (pro/max/ultra) [$default_plan]: " plan
fi
plan=$(printf '%s' "${plan:-$default_plan}" | tr '[:upper:]' '[:lower:]')
[[ "$plan" =~ ^(pro|max|ultra)$ ]] || { echo "$plan_name must be pro, max or ultra" >&2; exit 1; }
[[ "$url" == https://* ]] || { echo "$url_name must be an https URL" >&2; exit 1; }
[[ -n "$token" ]] || { echo "$token_name is empty" >&2; exit 1; }
printf '%s' "$url" | npx wrangler secret put "$url_name" >/dev/null
printf '%s' "$token" | npx wrangler secret put "$token_name" >/dev/null
printf '%s' "$plan" | npx wrangler secret put "$plan_name" >/dev/null
echo "Installed account $n (plan: $plan). The next cron round wakes it in turn (log event standby_fired, by_account)."
