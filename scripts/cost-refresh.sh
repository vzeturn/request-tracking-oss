#!/usr/bin/env bash
# Manual cost refresh: push this machine's coding-session AI to the hub, then make the hub re-measure its Fly cloud.
# The cost page already prices AI live from what is pushed; the cloud lines come from the 8-hour measurement.
#   scripts/cost-refresh.sh            (RT_INGEST_TOKEN from the environment or ~/.config/rt-kits)
#   RT_AI_DAYS_BACK=30 scripts/cost-refresh.sh   to backfill older transcripts
set -euo pipefail
cd "$(dirname "$0")/.."
# The hub origin: env RT_URL, else PUBLIC_URL of the rendered wrangler.jsonc (RT-1541); stops when neither is known.
RT_URL="$(node scripts/hub-url.mjs RT_URL)"
export RT_URL
: "${RT_INGEST_TOKEN:?set RT_INGEST_TOKEN (the ingest bearer)}"
python3 agent/ai_usage_push.py
curl -fsS --max-time 120 -X POST -H "Authorization: Bearer ${RT_INGEST_TOKEN}" "${RT_URL}/api/ingest/cost-refresh"
echo
