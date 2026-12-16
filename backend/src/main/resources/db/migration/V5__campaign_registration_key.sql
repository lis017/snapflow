ALTER TABLE campaign ADD COLUMN registration_key VARCHAR(36);
ALTER TABLE campaign ADD COLUMN registration_fingerprint CHAR(64);
CREATE UNIQUE INDEX campaign_owner_registration_key_idx ON campaign (owner_id, registration_key);
