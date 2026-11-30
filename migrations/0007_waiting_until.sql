-- A waiting request may carry the time work is expected to continue; the watcher asks for it then.
ALTER TABLE requests ADD COLUMN waiting_until TEXT NOT NULL DEFAULT '';
