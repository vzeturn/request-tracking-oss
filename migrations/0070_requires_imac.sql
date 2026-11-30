-- RT-0427 (ADR 0067): a request only the iMac works. The hub's ops agent and the cloud dispatcher never take it; the iMac
-- watcher does, with full authority to approve and deploy. Requests for a missing permission are filed with it set, and
-- the stuck request waits on them (waiting_blocked_by) so it resumes by itself once the permission request is done.
ALTER TABLE requests ADD COLUMN requires_imac INTEGER NOT NULL DEFAULT 0;
