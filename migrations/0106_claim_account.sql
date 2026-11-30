-- RT-0774: which Claude account (account-1..4) or machine (imac) holds the claim on a request, so accounts do not
-- overlap. Set when the claim is taken, cleared when it is released; claim_renewed_at (0065) is the heartbeat.
ALTER TABLE requests ADD COLUMN claim_account TEXT NOT NULL DEFAULT '';
