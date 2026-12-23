CREATE TABLE extraction_call_quota (
    account_id BIGINT PRIMARY KEY,
    usage_day DATE NOT NULL,
    calls INT NOT NULL,
    CONSTRAINT extraction_call_quota_account_fk FOREIGN KEY (account_id) REFERENCES app_user (id) ON DELETE CASCADE,
    CONSTRAINT extraction_call_quota_calls_check CHECK (calls >= 0)
);
