#!/usr/bin/env bash
# RT-1689 (ADR 0177): baseline vs new AI cost per job kind around a deploy, from ai_usage (read-only query).
#   scripts/ai-cost-compare.sh 2026-12-01T03:00:00Z        7 days before vs 7 days after that instant
#   scripts/ai-cost-compare.sh 2026-12-01T03:00:00Z 14     another window length in days
# Columns: kind, arm (baseline|new), calls, usd, usd_per_call, list_usd (no cache, no batch), hit_ratio (cache reads
# over all input). Batch answers are in ai_usage at half price; ai_batches holds how many and what they cost.
set -euo pipefail
cd "$(dirname "$0")/.."
AT="${1:?usage: scripts/ai-cost-compare.sh <deploy ISO time, UTC> [days]}"
DAYS="${2:-7}"
[[ "$AT" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?Z$ ]] || { echo "deploy time must be ISO UTC, e.g. 2026-12-01T03:00:00Z" >&2; exit 2; }
[[ "$DAYS" =~ ^[0-9]+$ ]] || { echo "days must be a whole number" >&2; exit 2; }
FROM="strftime('%Y-%m-%dT%H:%M:%fZ', '$AT', '-$DAYS days')"
TO="strftime('%Y-%m-%dT%H:%M:%fZ', '$AT', '+$DAYS days')"
SQL="SELECT kind, CASE WHEN created_at < '$AT' THEN 'baseline' ELSE 'new' END AS arm, COUNT(*) AS calls,
  ROUND(SUM(cost_usd), 4) AS usd, ROUND(SUM(cost_usd) / COUNT(*), 6) AS usd_per_call, ROUND(SUM(list_cost_usd), 4) AS list_usd,
  ROUND(1.0 * SUM(cache_read) / NULLIF(SUM(fresh_tokens + cache_read + cache_write), 0), 3) AS hit_ratio
FROM ai_usage WHERE created_at >= $FROM AND created_at < $TO GROUP BY kind, arm ORDER BY kind, arm"
npx wrangler d1 execute rt-db --remote --command "$SQL"
npx wrangler d1 execute rt-db --remote --command "SELECT kind, state, COUNT(*) AS batches, SUM(items) AS items, ROUND(SUM(cost_usd), 4) AS usd
FROM ai_batches WHERE created_at >= $FROM AND created_at < $TO GROUP BY kind, state"
