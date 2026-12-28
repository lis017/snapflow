ALTER TABLE email_reminder ADD COLUMN delivery_claim_token VARCHAR(36);
ALTER TABLE email_reminder ADD COLUMN delivery_claim_until BIGINT;
