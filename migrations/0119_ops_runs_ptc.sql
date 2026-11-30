-- RT-1073: which arm of the programmatic-tool-calling A/B a run was in (0 = plain tool loop, 1 = code execution).
ALTER TABLE ops_runs ADD COLUMN ptc INTEGER NOT NULL DEFAULT 0;
