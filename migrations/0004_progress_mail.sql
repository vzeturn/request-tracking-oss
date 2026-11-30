-- When the requester was last e-mailed about routine progress (tasks, cost, estimate), so a busy hour of
-- work becomes one e-mail instead of twenty. Status changes and replies are always e-mailed.
ALTER TABLE requests ADD COLUMN progress_mailed_at TEXT;
