-- RT-0234 (ADR 0041): the hub's AI decides more on its own and tells the requester what changed.
-- reject_ground/alternative: why the reading would turn a request down and what the requester can do instead.
-- told_planned_date: the planned date the requester was last told, so a later slip is e-mailed once.
ALTER TABLE triage ADD COLUMN reject_ground TEXT NOT NULL DEFAULT '';
ALTER TABLE triage ADD COLUMN alternative TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN told_planned_date TEXT;

-- Requests already under way: the date they show now is the one the requester knows; only later slips are mailed.
UPDATE requests SET told_planned_date = planned_date WHERE status IN ('approved', 'in_progress');
