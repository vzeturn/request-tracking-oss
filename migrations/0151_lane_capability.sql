-- RT-1621 (ADR 0173): the hub lanes take the approved work they used to hand back.
-- 1. route_misses.capability: the capability version of the lane when it missed (services/laneFit.ts LANE_CAPABILITY).
--    A miss excludes its lane only while the lane still has that version; the rows that exist today (back-filled from
--    hand-backs made before the risky lane, the slice plans and the new hand-back rules) get 1 and stop excluding.
-- 2. hub_code_jobs.checks: what a finished job implemented from the documented behaviour but only a real store, device
--    or person can confirm (JSON array of lines); the hub's delivery passes them on as partner_check.
-- Additive only: two columns with defaults, no rewrite of existing rows. D1 (SQLite) has no lock_timeout; ADD COLUMN
-- with a constant default changes the schema only.
ALTER TABLE route_misses ADD COLUMN capability INTEGER NOT NULL DEFAULT 1;
ALTER TABLE hub_code_jobs ADD COLUMN checks TEXT NOT NULL DEFAULT '';
