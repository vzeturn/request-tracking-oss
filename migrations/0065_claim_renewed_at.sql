-- When the holder last renewed or took the lease (RT-0387). With claimed_at and the holder's last check-in it shows on the
-- request why a due scheduled request was kept or released (ADR 0065).
ALTER TABLE requests ADD COLUMN claim_renewed_at TEXT NOT NULL DEFAULT '';
