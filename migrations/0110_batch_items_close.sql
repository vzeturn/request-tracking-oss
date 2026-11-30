-- RT-0934: a batch item stays active only while its request can still be worked (approved / in_progress).
-- Status changes are written from many places (deliver, accept, merge, cancel, needs-info sweep, ...); none of them
-- cleared batch_items, so 437 items of closed requests stayed active on prod. A trigger keeps the invariant for every
-- writer, present and future (ADR 0119). Nothing is deleted: the item is only marked inactive with released_at.
CREATE TRIGGER IF NOT EXISTS batch_items_release_on_close
AFTER UPDATE OF status ON requests
WHEN NEW.status NOT IN ('approved', 'in_progress') AND OLD.status IS NOT NEW.status
BEGIN
  UPDATE batch_items SET active = 0, released_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE request_id = NEW.id AND active = 1;
END;

-- Backfill: release the items already left behind.
UPDATE batch_items SET active = 0, released_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE active = 1 AND request_id IN (SELECT id FROM requests WHERE status NOT IN ('approved', 'in_progress'));
