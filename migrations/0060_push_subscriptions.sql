-- Web Push (RT-0366 L4): one row per browser that turned on device notifications. The endpoint is the push service
-- address of that browser; p256dh and auth are its public encryption keys (RFC 8291), not secrets of ours.
-- A row is deleted when the person turns notifications off or the push service answers 404/410 (gone).
CREATE TABLE push_subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT NOT NULL,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_ok_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_email);
