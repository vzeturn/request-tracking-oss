-- RT-1182 (d): label the ai_usage rows that carry no key (key_slot 0) where the key can be proven.
-- key_slot came with 0101 (RT-0701, first tagged row 2026-11-22T11:28:03Z); older rows were written with 0.
-- Before 2026-11-21T11:08:23Z (commit fef0ec2, the first code that knew a second key) the hub had only
-- ANTHROPIC_API_KEY, so those rows were served by key 1. Rows from that instant until tagging began may have been
-- served by key 1 or by key 3 (Kiro, added the same evening); nothing stored tells which, so they stay 0
-- ("unattributed"), which the budget keeps counting to key 1 (keyBudget.ts) and the Kiro report shows apart.
-- Data only, idempotent (a second run changes nothing), nothing deleted; the budget sums do not move (0 and 1 both
-- count to key 1).
UPDATE ai_usage SET key_slot = 1 WHERE key_slot = 0 AND created_at < '2026-11-21T11:08:23.000Z';
