-- Saved views of the request list (RT-0366 L3): a person's named filter set, kept on the server so it follows them across devices.
CREATE TABLE saved_views (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT NOT NULL,
  name       TEXT NOT NULL,
  query      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (user_email, name)
);
