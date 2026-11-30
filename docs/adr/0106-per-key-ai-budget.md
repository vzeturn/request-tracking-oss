# ADR 0106: per-API-key AI budget cycles and failover

Status: accepted (RT-0701, 2026-11-22). Amends ADR 0035 (hub AI budget) and the RT-0575 key failover.
(RT-0701's brief named this ADR 0105; that number was already taken by the Sentry ADR, so it is 0106.)

## Context
The hub has up to three Anthropic keys (ANTHROPIC_API_KEY, _2, _3 behind the private Kiro proxy). Since RT-0575 the
budget was one pool: the sum of every set key's monthly credit, on the calendar month. But each key's credit really
restarts on its own day (key 1 on the 12th, keys 2 and 3 on the 1st), and `ai_usage` did not record which key served
a call, so a spent key could not be told from a healthy one: key 1 ran out while the pool still showed room, and the
golden-set runner (single key, no failover) zero-scored whole tasks behind a bare "lỗi gọi model".

## Decision
1. **Record the slot.** `ai_usage.key_slot` (migration 0101, index `(key_slot, created_at)`). `failoverFetch` marks the
   answer it returns with the slot that served it: header `x-rt-key-slot` and, for JSON answers, `usage.rt_key_slot`,
   which `usageOf` turns into `UsageRecord.keySlot` and `recordUsage` stores. No caller changed. 0 = unknown (rows
   before the migration, hand-built records) and counts to key 1, the only key the hub had before RT-0575.
   `anthropicClient` now always goes through `failoverFetch`, even with one key.
2. **Per-key cycles.** `AI_KEY_USD_<slot>` (monthly USD) and `AI_KEY_RESET_DAY_<slot>` (1–28, Vietnam time). Defaults:
   key 1 200 USD from the 12th, key 2 100 USD from the 1st, key 3 200 USD (10 000 Kiro credits × 0.02) from the 1st.
   The cycle starts at local midnight of the most recent reset day (`src/ai/keyCycle.ts`, pure functions).
3. **Per-key windows.** What a key had left when a window began is spread over the days left in its cycle (today
   included): day = left / days × `KEY_DAY_SLACK` (2), week = left / days × 7 × `KEY_WEEK_SLACK` (1.5), each capped at
   what was left, so a window within its limit can never push the cycle past its cap. The cycle cap is the hard total.
4. **Spent keys rest and fail over.** Before each call the hub reads which set keys have spent their cycle
   (`exhaustedSlots`) and rests them until their reset date; a refusal that names the usage limit (402, or 429 / 400
   whose answer says "usage limit") rests the key until its reset date too (not the one-hour hard rest), even when it
   was the last key tried. The call goes to the next key; `ai_key_failover` is logged with `reason` `cycle_spent` or
   `usage_limit`. A failing budget read is logged (`ai_key_budget_read_failed`) and the call goes on as before.
   When every key is spent, the call still goes out (rested keys last), and the gate below decides as it always has.
5. **The gate.** `dailyBudget` sums the keys' windows (day, week, cycle reported as `month`), so the hub may spend while
   any key has room. `AI_DAILY_USD` / `AI_WEEKLY_USD` / `AI_MONTHLY_USD` still override a window (calendar window of all
   spend against that figure). `AI_BUDGET_OFF=1` (prod) still never refuses: measure only. The static
   `monthlyAiCap` / `weeklyCap` / `dailyCap` keep their names and now use the new credits (key 1 alone: 200 / 70 / 14).
6. **Visibility.** `GET /api/metrics/ai` carries `keys` (cap, spent in cycle, remaining, reset date, day and week
   windows, exhausted); the AI page of Metrics shows a "Ngân sách theo khoá API" block.
7. **Golden set.** `scripts/eval-golden.ts` builds the same key list (slot 1 from ANTHROPIC_API_KEY_EVAL /
   ANTHROPIC_API_KEY / file, slot 2 from ANTHROPIC_API_KEY_2 / `deploy/secrets/ANTHROPIC_API_KEY_2`, slot 3 only when
   ANTHROPIC_BASE_URL_3 answers) through the hub's client, so it fails over like the hub, prints which slot served the
   calls and the first underlying error of a task (masked for anything shaped like a key).

## Consequences
- Rows before the migration all count to key 1, so key 1's first cycle may look fuller than it was (spend of keys 2/3
  since 2026-11-12). It corrects itself at key 1's next reset (12 December).
- The rest memory is per isolate, as before; a new isolate re-reads the spent keys from D1 on its first call.
- A key's provider-side cycle may differ from the configured reset day; a usage-limit refusal still rests it, and the
  next isolate or reset tries it again.
- Not done: preferring a key that is within its day window over one that is past it (only cycle exhaustion reorders).
