-- The last Discord thread message the cron has read, so a typed reply is handled once whatever the request's status.
ALTER TABLE requests ADD COLUMN discord_read_id TEXT;
