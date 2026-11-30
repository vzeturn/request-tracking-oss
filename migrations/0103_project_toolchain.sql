-- RT-0667 (ADR 0108): the toolchain a project's work needs, so the hub wakes the account's routine whose environment
-- installs only that toolchain (ROUTINE_FIRE_URL_<TC>[_<n>]) and /mcp/dispatch hands a toolchain session only the
-- requests of projects with that toolchain. '' = not known: the account's general routine, every session may take it.
-- A later migration that rebuilds projects must carry toolchain over.
ALTER TABLE projects ADD COLUMN toolchain TEXT NOT NULL DEFAULT '' CHECK (toolchain IN ('', 'web', 'dotnet', 'flutter', 'go'));
