ALTER TABLE campaign ADD COLUMN registered_at BIGINT;
CREATE INDEX campaign_owner_registered_idx ON campaign (owner_id, registered_at);
