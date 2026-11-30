-- RT-1624 (ADR 0172): how a logged evidence read ended, so the hub's self-accept can tell a masked read of a project's
-- ops tool that returned data ('read') from one that was only attempted or refused. Additive; old rows keep ''.
ALTER TABLE inspect_reads ADD COLUMN outcome TEXT NOT NULL DEFAULT '';
