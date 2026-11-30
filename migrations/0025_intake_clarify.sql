-- RT-0159: the pre-review clarifies a request at intake. A question it asks may carry 2-4 one-tap answers, and every
-- reading proposes a normalised title, description and acceptance criteria for the owner to approve from.
ALTER TABLE triage ADD COLUMN quick_answers TEXT NOT NULL DEFAULT '[]';
ALTER TABLE triage ADD COLUMN proposed_title TEXT NOT NULL DEFAULT '';
ALTER TABLE triage ADD COLUMN proposed_description TEXT NOT NULL DEFAULT '';
ALTER TABLE triage ADD COLUMN proposed_criteria TEXT NOT NULL DEFAULT '[]';
