-- RT-0194: a wait on the AI hub names the request that builds the missing capability; its hand-over resumes the wait.
ALTER TABLE requests ADD COLUMN waiting_blocked_by INTEGER;
CREATE INDEX IF NOT EXISTS idx_requests_waiting_blocked_by ON requests(waiting_blocked_by) WHERE waiting_blocked_by IS NOT NULL;
