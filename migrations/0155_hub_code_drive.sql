-- RT-1687 (ADR 0175): hub code jobs driven by a Cloudflare Workflow instead of the 5-minute cron.
-- hub_code_loops.owner:  the Workflow instance working the loop ('' = a cron tick). A retried step of that instance
--                        takes back the loops its dead attempt left active, from their last checkpoint.
-- hub_code_loops.faults: transient faults (runner or model unreachable, a dead step) the job continued after, from its
--                        checkpoint; past the limit the job fails and the round is tried again from scratch.
-- Additive only: two columns with constant defaults, no rewrite of existing rows (D1/SQLite has no lock_timeout).
ALTER TABLE hub_code_loops ADD COLUMN owner TEXT NOT NULL DEFAULT '';
ALTER TABLE hub_code_loops ADD COLUMN faults INTEGER NOT NULL DEFAULT 0;
