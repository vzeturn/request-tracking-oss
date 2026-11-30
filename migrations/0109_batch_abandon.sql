-- RT-0882: a lead session that stops reporting loses its batch, and every batch says why it stopped.
--   stop_reason  why the session ended (lead.sh writes it on exit, interrupt or error; first reason wins; the 5-minute
--                job writes 'abandoned: ...' when it reclaims a silent batch that never wrote one)
--   stopped_at   when that reason was recorded
--   dirty        the session reported unsaved changes in a checkout when it stopped (last report wins); a dirty batch is
--                kept and reported until the hold dispatch_tuning.batch_dirty_hold_minutes runs out, then released anyway
--   dirty_note   which checkouts, for the finding text
--   abandoned_at set in the same transaction that releases the batch's requests
ALTER TABLE dispatch_batches ADD COLUMN stop_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE dispatch_batches ADD COLUMN stopped_at TEXT NOT NULL DEFAULT '';
ALTER TABLE dispatch_batches ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dispatch_batches ADD COLUMN dirty_note TEXT NOT NULL DEFAULT '';
ALTER TABLE dispatch_batches ADD COLUMN abandoned_at TEXT NOT NULL DEFAULT '';
