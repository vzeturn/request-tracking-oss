-- RT-0581: a request the owner must approve themselves. The AI pre-review reads it (advice only) but never approves,
-- fast-tracks, merges, rejects or asks on it. Set for capability grants that widen access or are destructive, filed
-- through the chat only on the owner's click.
ALTER TABLE requests ADD COLUMN owner_hold INTEGER NOT NULL DEFAULT 0;
