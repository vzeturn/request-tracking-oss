-- A hub wait names what it needs as a task on the request that builds it (RT-0339). When that task is done or
-- cancelled, the waiting request becomes due at once instead of waiting for the whole blocker to be handed over.
ALTER TABLE tasks ADD COLUMN unblocks_request_id INTEGER REFERENCES requests (id);
CREATE INDEX idx_tasks_unblocks ON tasks (unblocks_request_id) WHERE unblocks_request_id IS NOT NULL;
