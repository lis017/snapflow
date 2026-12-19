CREATE TABLE saga_order (
    id VARCHAR(36) PRIMARY KEY,
    amount BIGINT NOT NULL CHECK (amount > 0),
    state VARCHAR(24) NOT NULL,
    cancelled BOOLEAN NOT NULL DEFAULT FALSE,
    provider_version INT NOT NULL DEFAULT 0,
    retry_at BIGINT NOT NULL DEFAULT 0,
    INDEX saga_due (state, retry_at, id)
);

CREATE TABLE saga_audit (
    seq BIGINT AUTO_INCREMENT PRIMARY KEY,
    order_id VARCHAR(36) NOT NULL,
    before_state VARCHAR(24),
    after_state VARCHAR(24) NOT NULL,
    provider_version INT NOT NULL,
    reason VARCHAR(32) NOT NULL,
    occurred_at BIGINT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES saga_order(id),
    INDEX saga_audit_order (order_id, seq)
);
