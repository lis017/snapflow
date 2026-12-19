CREATE TABLE campaign_audit (
    seq BIGINT AUTO_INCREMENT PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    campaign_id BIGINT NOT NULL,
    action VARCHAR(24) NOT NULL,
    before_status VARCHAR(24),
    after_status VARCHAR(24),
    occurred_at BIGINT NOT NULL,
    CONSTRAINT campaign_audit_owner_fk FOREIGN KEY (owner_id) REFERENCES app_user (id) ON DELETE CASCADE,
    CONSTRAINT campaign_audit_action_check CHECK (
        (action = 'CREATED' AND before_status IS NULL AND after_status IS NOT NULL)
        OR (action = 'STATUS_CHANGED' AND before_status IS NOT NULL AND after_status IS NOT NULL AND before_status <> after_status)
        OR (action = 'DELETED' AND before_status IS NOT NULL AND after_status IS NULL)
    )
);

CREATE INDEX campaign_audit_owner_history_idx ON campaign_audit (owner_id, campaign_id, seq);
