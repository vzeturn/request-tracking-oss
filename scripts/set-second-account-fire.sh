#!/usr/bin/env bash
# Kept for backward compatibility: installs account 2's routine secrets (ROUTINE_FIRE_URL_2 / ROUTINE_FIRE_TOKEN_2 /
# ROUTINE_PLAN_2) through scripts/set-account-fire.sh (RT-0659).
# Usage: scripts/set-second-account-fire.sh            (prompts, token input hidden)
#        scripts/set-second-account-fire.sh <env-file>  (file with ROUTINE_FIRE_URL_2=... and ROUTINE_FIRE_TOKEN_2=...)
set -euo pipefail
exec "$(dirname "$0")/set-account-fire.sh" 2 "$@"
