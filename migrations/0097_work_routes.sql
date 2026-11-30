-- RT-0670 (ADR 0103): the model route the hub gave each request handed to the cloud, and the model a session reports
-- it actually used, so cost and first-pass review can be compared by model x tier.
CREATE TABLE work_routes (
  request_id INTEGER PRIMARY KEY REFERENCES requests(id),
  tier       TEXT NOT NULL,
  model      TEXT NOT NULL,
  effort     TEXT NOT NULL,
  reviewer   TEXT NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  used_model TEXT NOT NULL DEFAULT '',
  routed_at  TEXT NOT NULL
);
CREATE INDEX work_routes_routed ON work_routes (routed_at);
