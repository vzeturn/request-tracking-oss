-- RT-0173: Acme labor is billed at the 2026 promotional rate (350.000 đ/giờ, until 2026-12) published by the
-- SR Cost Calculator. Labor already logged on Acme projects at the standard rate is repriced so the cost page matches
-- the statement. Logs with amount 0 (package work) keep 0; their worth is computed from the statement's rate.
-- Idempotent: re-running yields the same amounts.
UPDATE work_logs
SET amount_vnd = CAST(ROUND(hours * 350000) AS INTEGER)
WHERE kind = 'labor'
  AND month BETWEEN '2026-01' AND '2026-12'
  AND amount_vnd > 0
  AND hours IS NOT NULL
  AND project_id IN (SELECT id FROM projects WHERE org = 'acme');
