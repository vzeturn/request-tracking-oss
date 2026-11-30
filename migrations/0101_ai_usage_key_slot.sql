-- RT-0701 (ADR 0106): each AI call records which API key slot served it, so every key has its own budget and cycle.
-- 0 = unknown (rows written before this migration, or a call that did not go through the hub's failover fetch); the
-- budget counts slot 0 to slot 1, the only key the hub had before RT-0575.
-- A later migration that rebuilds ai_usage must carry key_slot over.
ALTER TABLE ai_usage ADD COLUMN key_slot INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ai_usage_key_slot ON ai_usage (key_slot, created_at);
