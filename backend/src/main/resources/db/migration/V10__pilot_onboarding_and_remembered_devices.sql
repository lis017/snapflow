CREATE TABLE account_claim_redemption (
    invite_digest CHAR(64) PRIMARY KEY
);

CREATE TABLE account_remembered_device (
    token_digest CHAR(64) PRIMARY KEY,
    account_id BIGINT NOT NULL,
    credential_version BIGINT NOT NULL,
    expires_epoch BIGINT NOT NULL,
    CONSTRAINT remembered_device_account_fk FOREIGN KEY (account_id) REFERENCES app_user (id) ON DELETE CASCADE
);

CREATE INDEX remembered_device_expiry_idx ON account_remembered_device (expires_epoch);
CREATE INDEX remembered_device_account_idx ON account_remembered_device (account_id);
