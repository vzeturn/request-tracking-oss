-- When a holder took the lease fresh (a renewal does not move it). A scheduled request that fell due and whose machine
-- holder neither touched it nor claimed it again for 20 minutes loses the lease (RT-0392, ADR 0065).
ALTER TABLE requests ADD COLUMN claimed_at TEXT NOT NULL DEFAULT '';
