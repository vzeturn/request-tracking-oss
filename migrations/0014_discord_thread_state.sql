-- Whether the request's Discord thread is shown ('active') or archived, so the channel lists only threads that need someone.
ALTER TABLE requests ADD COLUMN discord_thread_state TEXT;
