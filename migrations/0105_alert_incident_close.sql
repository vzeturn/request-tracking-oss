-- RT-0728: product alerts of one cause collapse onto one row, and a row whose condition stayed quiet for the window is
-- closed (it stops counting as active). Nothing is deleted: closing and merging only set these columns; a recurrence
-- clears them again (src/services/alertHooks.ts, src/services/alertLifecycle.ts).
--   merge_key     (alert kind + object + tenant), the key variants of one cause share (src/services/alertKeys.ts).
--   merged_into   fingerprint of the row this one was folded into; alerts under this fingerprint count there.
--   closed_at     when the row stopped counting as active ('' = active).
--   closed_reason 'quiet' (no recurrence within the window), 'resolved' (same, and its request is closed) or 'merged'.
ALTER TABLE alert_incidents ADD COLUMN merge_key TEXT NOT NULL DEFAULT '';
ALTER TABLE alert_incidents ADD COLUMN merged_into TEXT NOT NULL DEFAULT '';
ALTER TABLE alert_incidents ADD COLUMN closed_at TEXT NOT NULL DEFAULT '';
ALTER TABLE alert_incidents ADD COLUMN closed_reason TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_alert_incidents_merge ON alert_incidents (project_id, merge_key);
CREATE INDEX idx_alert_incidents_closed ON alert_incidents (closed_at, project_id);
