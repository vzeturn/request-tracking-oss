-- RT-1624 (ADR 0171): lane fit. The router reading also stores the lane whose capability covers the request (hub_code,
-- hub_code_risky, hub_plan, session; services/laneFit.ts), the router's hour estimate and its slice count. A lane that
-- hands a request back records a miss here; the reading is then dropped so the next router run reads the request again
-- with the miss reason and the missed lane excluded. model_router_triage.state keeps its CHECK (ok, failed), so a miss
-- is a dropped row plus this history, not a new state.
-- Additive only: three new columns with defaults, one new table and its index.
ALTER TABLE model_router_triage ADD COLUMN lane TEXT NOT NULL DEFAULT '';
ALTER TABLE model_router_triage ADD COLUMN est_hours REAL;
ALTER TABLE model_router_triage ADD COLUMN slices INTEGER;

CREATE TABLE IF NOT EXISTS route_misses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES requests (id),
  lane        TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  -- The reading the miss replaced (JSON), '' when there was none.
  prior       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_route_misses_request ON route_misses (request_id);
