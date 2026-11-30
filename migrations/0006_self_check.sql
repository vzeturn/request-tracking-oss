-- What the team checked itself before handing over, and what only the partner can check.
-- A delivery with a self-check and nothing left for the partner closes without waiting for acceptance.
ALTER TABLE requests ADD COLUMN verification TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN partner_check TEXT NOT NULL DEFAULT '';
-- Work that is under way but cannot move: who it waits on ('owner', 'partner', 'external') and for what.
ALTER TABLE requests ADD COLUMN waiting_on TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN waiting_note TEXT NOT NULL DEFAULT '';
