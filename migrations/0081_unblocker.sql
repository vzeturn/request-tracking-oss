-- RT-0561: "Gỡ chặn" flag. A request marked unblocker is dispatched before every other request, whatever its priority.
ALTER TABLE requests ADD COLUMN unblocker INTEGER NOT NULL DEFAULT 0;

-- Open requests another request is parked on right now, and open permission grants the AI filed, start marked.
UPDATE requests SET unblocker = 1
WHERE status NOT IN ('delivered', 'accepted', 'rejected', 'cancelled')
  AND (origin = 'ai_grant' AND title LIKE 'Cấp cho trợ lý AI:%'
    OR id IN (SELECT waiting_blocked_by FROM requests
              WHERE status = 'in_progress' AND waiting_on = 'hub' AND waiting_blocked_by IS NOT NULL));
