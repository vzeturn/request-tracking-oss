-- Waiting reasons become owner / partner / scheduled (ADR 0003). A third-party wait that had a resume time is a
-- schedule the AI set itself; one without a time needs a person to follow up, so it becomes the owner's.
UPDATE requests SET waiting_on = CASE WHEN waiting_until <> '' THEN 'scheduled' ELSE 'owner' END WHERE waiting_on = 'external';
