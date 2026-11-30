-- RT-1056: requests the hub marked "bắt buộc iMac" itself because the iMac was online (imac_pref = 1), so it can take
-- the mark off again when the iMac stays quiet; 2 = the owner took the mark off by hand, never re-marked; 0 = neither.
ALTER TABLE requests ADD COLUMN imac_pref INTEGER NOT NULL DEFAULT 0;
